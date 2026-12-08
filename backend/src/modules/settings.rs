//! 管理端设置 / 域名 / 上传 / 公共媒体路由。
//!
//! - GET  /api/admin/settings            —— 站点 + 存储设置视图（token 只回 "已设置/提示")
//! - PUT  /api/admin/settings            —— 更新（先校验后写）
//! - POST /api/admin/settings/test-telegram —— 探测 TG Bot / Chat（只读）
//! - POST /api/admin/uploads             —— multipart 图片上传（≤8MB，png/jpeg/gif/webp/avif）
//! - GET  /api/admin/domain              —— 当前域名配置 + 上次应用结果
//! - PUT  /api/admin/domain              —— 校验并保存（不应用）
//! - POST /api/admin/domain/preview      —— 生成 Nginx 配置预览（不落盘）
//! - POST /api/admin/domain/apply        —— 事务：校验 → 暂存证书 → sudo 助手应用 → 成功才持久化
//! - GET  /api/media/{name}              —— 公共：解密并流式返回图片（immutable 缓存）

use crate::{
    domain::{self, ApplyDomainInput, DomainSettings},
    error::AppError,
    settings::{self, UpdateSiteInput},
    state::AppState,
    storage::{self, MediaStore},
};
use axum::{
    extract::{Multipart, Path, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;

use super::auth::AdminSession;

// ---------- 站点 / 存储设置 ----------

pub async fn admin_settings_get(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let s = settings::load(&state.pool, &state.cfg).await?;
    Ok(Json(settings::view(&s)))
}

pub async fn admin_settings_put(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<UpdateSiteInput>,
) -> Result<impl IntoResponse, AppError> {
    let s = settings::apply(&state.pool, &state.cfg, input).await?;
    Ok(Json(settings::view(&s)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestTelegramInput {
    pub tg_bot_token: Option<String>,
    pub tg_chat_id: Option<String>,
}

pub async fn test_telegram(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<TestTelegramInput>,
) -> Result<impl IntoResponse, AppError> {
    let s = settings::load(&state.pool, &state.cfg).await?;
    let token = input
        .tg_bot_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or(s.tg_bot_token);
    let chat_id = input
        .tg_chat_id
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or(s.tg_chat_id);
    if token.is_empty() || chat_id.is_empty() {
        return Err(AppError::BadRequest("请填写 Bot Token 和 Chat ID".into()));
    }
    let (bot, chat) = storage::tg_probe(&token, &chat_id).await?;
    Ok(Json(json!({ "ok": true, "bot": bot, "chat": chat })))
}

// ---------- 图片上传 ----------

pub async fn upload(
    State(state): State<AppState>,
    _session: AdminSession,
    mut multipart: Multipart,
) -> Result<impl IntoResponse, AppError> {
    let mut data: Option<Vec<u8>> = None;
    let mut content_type = String::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("multipart 解析失败：{e}")))?
    {
        if field.name() != Some("file") {
            continue;
        }
        content_type = field.content_type().unwrap_or("").to_string();
        let bytes = field
            .bytes()
            .await
            .map_err(|e| AppError::BadRequest(format!("读取上传内容失败：{e}")))?;
        data = Some(bytes.to_vec());
    }
    let data = data.ok_or_else(|| AppError::BadRequest("缺少文件字段（file）".into()))?;
    if data.len() > 8 * 1024 * 1024 {
        return Err(AppError::BadRequest("单张图片不能超过 8MB".into()));
    }
    let store = MediaStore {
        pool: state.pool.clone(),
        cfg: state.cfg.clone(),
        master_key: state.content_key,
    };
    let stored = store.store(&data, &content_type).await?;
    Ok(Json(json!({
        "ok": true,
        "url": stored.url,
        "sha256": stored.sha256,
        "content_type": stored.content_type,
        "size": stored.size,
    })))
}

/// GET /api/media/<sha256>.<ext> —— 公共读取，解密流式返回。
pub async fn media_get(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let (sha, _ext) = name
        .rsplit_once('.')
        .ok_or(AppError::NotFound)?;
    let store = MediaStore {
        pool: state.pool.clone(),
        cfg: state.cfg.clone(),
        master_key: state.content_key,
    };
    let (bytes, content_type) = store.fetch(sha).await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable".to_string()),
            (header::ETAG, format!("\"{sha}\"")),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        bytes,
    ))
}

// ---------- 域名 / CDN ----------

pub async fn domain_get(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let s = domain::load(&state.pool).await?;
    let result = domain::read_result(&state.cfg);
    Ok(Json(json!({
        "settings": s,
        "result": result,
        "helper": domain::helper_path(),
    })))
}

pub async fn domain_put(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<DomainSettings>,
) -> Result<impl IntoResponse, AppError> {
    let port = state.cfg.bind.port();
    let (norm, warnings) = domain::normalize(&input, port)?;
    domain::save(&state.pool, &norm).await?;
    Ok(Json(json!({ "ok": true, "settings": norm, "warnings": warnings })))
}

pub async fn domain_preview(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<DomainSettings>,
) -> Result<impl IntoResponse, AppError> {
    let port = state.cfg.bind.port();
    let (norm, warnings) = domain::normalize(&input, port)?;
    let nginx = domain::build_nginx(&norm, port);
    Ok(Json(json!({ "ok": true, "nginx": nginx, "warnings": warnings })))
}

pub async fn domain_apply(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<ApplyDomainInput>,
) -> Result<impl IntoResponse, AppError> {
    let port = state.cfg.bind.port();
    let (norm, warnings) = domain::normalize(&input.settings, port)?;

    // 暂存证书（0600），由 root 助手校验并就位
    let state_dir = domain::state_dir(&state.cfg);
    std::fs::create_dir_all(&state_dir).map_err(AppError::internal)?;
    let mut staged: Vec<String> = Vec::new();
    for (which, pair) in &input.certs {
        if which != "user" && which != "admin" {
            return Err(AppError::BadRequest(format!("未知证书入口：{which}")));
        }
        let pem = pair.cert_pem.trim();
        let key = pair.key_pem.trim();
        if !pem.contains("BEGIN CERTIFICATE") {
            return Err(AppError::BadRequest(format!("{which} 证书不是有效的 PEM")));
        }
        if !key.contains("PRIVATE KEY") {
            return Err(AppError::BadRequest(format!("{which} 私钥不是有效的 PEM")));
        }
        let pem_path = domain::cert_stage_path(&state.cfg, which, "pem");
        let key_path = domain::cert_stage_path(&state.cfg, which, "key");
        write_private(&pem_path, &(pem.to_string() + "\n"), 0o600)?;
        write_private(&key_path, &(key.to_string() + "\n"), 0o600)?;
        staged.push(which.clone());
    }
    // Full/Strict 需要证书：要么已暂存，要么磁盘上已有（cf 模式默认自签 / acme 模式 certbot）
    let cert_state = |which: &str| -> bool {
        staged.contains(&which.to_string())
            || state_dir.join(format!("certs/{which}.pem")).exists()
            || std::path::Path::new("/etc/ssl/blog/origin.pem").exists()
            || which_host_cert_exists(&norm, which)
    };
    let nginx = domain::build_nginx(&norm, port);
    let request_id = format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let request = json!({
        "id": request_id,
        "settings": norm,
        "nginx": nginx,
        "hosts": {
            "user": input.settings.user_host,
            "admin": input.settings.admin_host,
        },
        "staged": staged,
        "certChecks": {
            "user": cert_state("user"),
            "admin": cert_state("admin"),
        },
        "warnings": warnings,
    });
    let request_path = state_dir.join("domain-request.json");
    write_private(&request_path, &serde_json::to_string_pretty(&request).map_err(AppError::internal)?, 0o600)?;

    // 调用 root 助手：写盘 → nginx -t → reload → 失败回滚
    let helper = domain::helper_path();
    if !std::path::Path::new(&helper).exists() {
        return Err(AppError::Internal(format!(
            "未安装域名应用助手 {helper}（请重新运行 deploy/install.sh 后再试）"
        )));
    }
    let child = tokio::process::Command::new("sudo")
        .arg("-n")
        .arg(&helper)
        .arg(&request_path)
        .output();
    let output = tokio::time::timeout(std::time::Duration::from_secs(60), child)
        .await
        .map_err(|_| AppError::Internal("域名应用助手超时（60s），未确认配置是否生效".into()))?
        .map_err(|e| AppError::Internal(format!("无法调用 sudo {helper}：{e}")))?;

    let result = domain::read_result(&state.cfg);
    let ok = output.status.success() && result.as_ref().and_then(|r| r.get("ok")).and_then(|v| v.as_bool()).unwrap_or(false);
    if ok {
        domain::save(&state.pool, &norm).await?;
        Ok(Json(json!({ "ok": true, "result": result, "warnings": warnings })))
    } else {
        let err = result
            .as_ref()
            .and_then(|r| r.get("error"))
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| String::from_utf8_lossy(&output.stderr).chars().take(400).collect());
        Err(AppError::Internal(format!("域名应用失败（已回滚）：{err}")))
    }
}

fn write_private(path: &std::path::Path, content: &str, mode: u32) -> Result<(), AppError> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).truncate(true).write(true).mode(mode);
    let mut f = opts.open(path).map_err(|e| AppError::internal(format!("写 {}: {e}", path.display())))?;
    use std::io::Write;
    f.write_all(content.as_bytes()).map_err(AppError::internal)?;
    Ok(())
}

fn which_host_cert_exists(norm: &DomainSettings, which: &str) -> bool {
    let host = if which == "user" { &norm.user_host } else { &norm.admin_host };
    if host.is_empty() {
        return false;
    }
    std::path::Path::new(&format!("/etc/letsencrypt/live/{host}/fullchain.pem")).exists()
}
