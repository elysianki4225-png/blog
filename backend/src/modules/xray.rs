//! 管理端「Telegram 代理」与「Xray」安装（全部需要管理员会话）。
//!
//! - GET    /api/admin/tg-proxy         —— 环境（BLOG_TG_NETWORK / BLOG_TG_DIRECT）+ 当前代理 + 助手/Xray 就位状态
//! - POST   /api/admin/tg-proxy/probe   —— 重新探测：TG 直连是否可达 + 当前代理是否可达
//! - PUT    /api/admin/tg-proxy         —— 保存 none/socks5/http（xray 只经 install 进入）
//! - DELETE /api/admin/tg-proxy         —— 关闭用户代理（xray 模式请走 uninstall）
//! - POST   /api/admin/xray/install     —— 校验免责声明 + vless/vmess URI → root 助手安装 → 启用本地 SOCKS 并写回 meta
//! - POST   /api/admin/xray/uninstall   —— 停用并删除 Xray（仅删 /usr/local/bin/xray、配置与专属 systemd 单元）

use crate::{
    error::AppError,
    proxy,
    state::AppState,
    xray,
};
use axum::{extract::State, response::IntoResponse, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use super::auth::AdminSession;

/// Xray 二进制路径（与助手约定一致）。
const XRAY_BIN: &str = "/usr/local/bin/xray";

async fn status_json(state: &AppState) -> Result<Value, AppError> {
    let p = proxy::load(&state.pool).await?;
    Ok(json!({
        // 部署脚本探测结果（环境变量注入，重启生效）——仅提示，不影响行为
        "network": state.cfg.tg_network,       // cn | intl | unknown
        "direct_env": state.cfg.tg_direct,     // ok | fail | unknown
        "proxy": p,
        "xray": {
            "installed": std::path::Path::new(XRAY_BIN).exists(),
            "helper": xray::helper_path(),
            "helper_present": std::path::Path::new(&xray::helper_path()).exists(),
        },
    }))
}

/// GET /api/admin/tg-proxy
pub async fn tg_proxy_get(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    Ok(Json(status_json(&state).await?))
}

/// POST /api/admin/tg-proxy/probe —— 现场探测（直连 + 当前代理）；不落库
pub async fn tg_proxy_probe(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let direct = proxy::probe_direct().await;
    let via = proxy::probe_via_proxy(&state.pool).await?;
    Ok(Json(json!({
        "direct_ok": direct,
        "proxy_ok": via,   // null = 未配置代理
        "probed_at": sqlx::query_scalar::<_, String>("SELECT datetime('now','localtime')")
            .fetch_one(&state.pool)
            .await
            .unwrap_or_default(),
    })))
}

#[derive(Deserialize)]
pub struct SetProxyInput {
    pub mode: String,
    #[serde(default)]
    pub url: Option<String>,
}

/// PUT /api/admin/tg-proxy —— 仅 none/socks5/http；保存后立刻带代理探测一次给反馈
pub async fn tg_proxy_put(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<SetProxyInput>,
) -> Result<impl IntoResponse, AppError> {
    match input.mode.as_str() {
        "none" => {
            proxy::save(&state.pool, &proxy::TgProxy::direct()).await?;
        }
        "socks5" | "http" => {
            let url = proxy::validate_proxy_url(&input.mode, input.url.as_deref().unwrap_or(""))?;
            proxy::save(
                &state.pool,
                &proxy::TgProxy { mode: input.mode.clone(), url: Some(url), xray: None },
            ).await?;
        }
        "xray" => {
            return Err(AppError::BadRequest(
                "Xray 模式请使用下面的「安装 Xray 并启用」按钮（需要填入境外节点 URI）".into(),
            ));
        }
        other => return Err(AppError::BadRequest(format!("未知代理模式：{other}（none | socks5 | http）"))),
    }
    let saved = proxy::load(&state.pool).await?;
    let via = proxy::probe_via_proxy(&state.pool).await?;
    Ok(Json(json!({ "ok": true, "proxy": saved, "proxy_ok": via })))
}

/// DELETE /api/admin/tg-proxy —— 关闭代理（不删除 Xray）
pub async fn tg_proxy_delete(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let cur = proxy::load(&state.pool).await?;
    if cur.mode == "xray" {
        return Err(AppError::BadRequest(
            "当前代理是 Xray（本机 SOCKS 入站）。请使用「卸载 Xray」一并清理；若只想暂时停用，可选择 http/none 并保留安装".into(),
        ));
    }
    proxy::save(&state.pool, &proxy::TgProxy::direct()).await?;
    Ok(Json(json!({ "ok": true, "proxy": proxy::load(&state.pool).await? })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XrayInstallInput {
    pub upstream_uri: String,
    /// 必须显式为 true（前端有免责声明勾选框）
    #[serde(default)]
    pub disclaimer_accepted: bool,
}

/// POST /api/admin/xray/install
pub async fn xray_install(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<XrayInstallInput>,
) -> Result<impl IntoResponse, AppError> {
    if !input.disclaimer_accepted {
        return Err(AppError::BadRequest("请先阅读并勾选法律免责声明".into()));
    }
    let uri = input.upstream_uri.trim();
    if uri.is_empty() {
        return Err(AppError::BadRequest("请粘贴境外节点的 vless:// 或 vmess:// 分享链接".into()));
    }
    if uri.chars().count() > 2048 {
        return Err(AppError::BadRequest("分享链接过长".into()));
    }

    let (outbound, label) = xray::parse_upstream(uri)?;
    let upstream_host = outbound
        .pointer("/settings/vnext/0/address")
        .and_then(Value::as_str)
        .unwrap_or("?")
        .to_string();
    let port = xray::pick_free_port()?;
    let config = xray::build_config(&outbound, port);

    // 暂存配置（root 助手只读自己的目录，这里写 0600 即可）
    let state_dir = xray::state_dir(&state.cfg);
    std::fs::create_dir_all(&state_dir).map_err(AppError::internal)?;
    let staged = state_dir.join("xray-staged-config.json");
    std::fs::write(&staged, serde_json::to_string_pretty(&config).map_err(AppError::internal)?)
        .map_err(AppError::internal)?;

    let payload = json!({
        "action": "install",
        "staged_config": staged,
        "socks_port": port,
    });
    let result = xray::run_helper(&state.cfg, payload, 300).await?;
    let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !ok {
        let err = result.get("error").and_then(Value::as_str).unwrap_or("未知错误").to_string();
        let log = result.get("log").and_then(Value::as_str).unwrap_or("").to_string();
        return Err(AppError::Internal(if log.is_empty() {
            format!("Xray 安装失败：{err}")
        } else {
            format!("Xray 安装失败：{err}（{log}）")
        }));
    }
    let version = result.get("version").and_then(Value::as_str).unwrap_or("").to_string();
    let installed_at: String = sqlx::query_scalar("SELECT datetime('now','localtime')")
        .fetch_one(&state.pool)
        .await
        .unwrap_or_else(|_| "?".into());

    proxy::save(
        &state.pool,
        &proxy::TgProxy {
            mode: "xray".into(),
            url: Some(format!("socks5://127.0.0.1:{port}")),
            xray: Some(proxy::XrayInfo {
                upstream_host,
                port,
                version,
                installed_at,
            }),
        },
    ).await?;
    let via = proxy::probe_via_proxy(&state.pool).await?;
    Ok(Json(json!({
        "ok": true,
        "label": label,
        "proxy": proxy::load(&state.pool).await?,
        "proxy_ok": via,
    })))
}

/// POST /api/admin/xray/uninstall
pub async fn xray_uninstall(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let payload = json!({ "action": "uninstall" });
    let result = xray::run_helper(&state.cfg, payload, 60).await?;
    let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !ok {
        let err = result.get("error").and_then(Value::as_str).unwrap_or("未知错误").to_string();
        return Err(AppError::Internal(format!("Xray 卸载失败：{err}")));
    }
    let cur = proxy::load(&state.pool).await?;
    if cur.mode == "xray" {
        proxy::save(&state.pool, &proxy::TgProxy::direct()).await?;
    }
    Ok(Json(json!({ "ok": true, "proxy": proxy::load(&state.pool).await? })))
}
