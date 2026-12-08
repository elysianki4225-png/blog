//! 通行密钥 / 安全密钥（WebAuthn / FIDO2）。
//!
//! 注册（需已登录会话，避免他人把自己的密钥塞进你的账号）：
//!   POST /api/admin/passkeys/register/start    → 生成注册挑战
//!   POST /api/admin/passkeys/register/finish   → 校验并保存公钥
//! 登录（公开；与密码登录并列）：
//!   POST /api/admin/passkeys/login/start       → 生成认证挑战（allowCredentials = 已注册密钥）
//!   POST /api/admin/passkeys/login/finish      → 校验断言并签发会话 Cookie（与密码登录同一会话体系）
//! 管理：
//!   GET    /api/admin/passkeys                  → 列出已注册的密钥
//!   DELETE /api/admin/passkeys/{credential_id}  → 删除一枚密钥
//!
//! 挑战是一次性且 5 分钟失效，仅保存在内存中（单进程部署 + SQLite，重启后未完成的
//! 挑战自然作废，重新发起即可）。浏览器侧的二进制字段均为 base64url（无填充）。

use crate::{
    db,
    error::AppError,
    modules::auth::{session_cookie, AdminSession},
    state::AppState,
};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use webauthn_rs::prelude::*;

const CHALLENGE_TTL: Duration = Duration::from_secs(300);

/// 未完成的 WebAuthn 挑战（注册 + 认证），内存驻留、一次性消费。
#[derive(Default)]
pub struct ChallengeStore {
    registrations: HashMap<String, (PasskeyRegistration, Instant)>,
    authentications: HashMap<String, (PasskeyAuthentication, Instant)>,
}

impl ChallengeStore {
    fn sweep(&mut self) {
        let now = Instant::now();
        self.registrations.retain(|_, (_, t)| now.duration_since(*t) < CHALLENGE_TTL);
        self.authentications.retain(|_, (_, t)| now.duration_since(*t) < CHALLENGE_TTL);
    }
}

fn new_challenge_id() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 18]>())
}

fn b64u_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn b64u_decode(s: &str) -> Result<Vec<u8>, AppError> {
    URL_SAFE_NO_PAD
        .decode(s.trim())
        .map_err(|_| AppError::BadRequest("安全密钥凭据编码不正确".to_string()))
}

/// 依赖 PUBLIC_BASE_URL 的域名部分构造 WebAuthn 实例；
/// 未配置（例如纯 IP 访问）时返回 None，安全密钥接口会提示未启用。
pub fn build_webauthn(public_base_url: &str) -> Option<Arc<Webauthn>> {
    let url = url::Url::parse(public_base_url).ok()?;
    let rp_id = url.domain()?.to_string();
    let origin = url.origin().ascii_serialization();
    let origin_url = url::Url::parse(&origin).ok()?;
    WebauthnBuilder::new(&rp_id, &origin_url)
        .ok()
        .and_then(|b| b.rp_name("博客管理员").build().ok())
        .map(Arc::new)
}

/// 本站固定的「管理员用户」唯一 id（存 meta； authenticator 可能据此识别账号）。
async fn admin_unique_id(pool: &sqlx::SqlitePool) -> Result<Uuid, AppError> {
    const KEY: &str = "admin_user_unique_id";
    if let Some(existing) = db::get_meta(pool, KEY).await? {
        if let Ok(id) = Uuid::parse_str(&existing) {
            return Ok(id);
        }
    }
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(KEY)
    .bind(id.to_string())
    .execute(pool)
    .await?;
    Ok(id)
}

/// 读取全部已注册的 Passkey（按注册时间排序）。
async fn load_passkeys(pool: &sqlx::SqlitePool) -> Result<Vec<Passkey>, AppError> {
    let rows = sqlx::query("SELECT passkey FROM webauthn_credentials ORDER BY created_at, credential_id")
        .fetch_all(pool)
        .await?;
    let mut keys = Vec::with_capacity(rows.len());
    for row in rows {
        let raw: String = row.try_get("passkey")?;
        let key: Passkey = serde_json::from_str(&raw)
            .map_err(|e| AppError::internal(format!("安全密钥数据损坏：{e}")))?;
        keys.push(key);
    }
    Ok(keys)
}

/// RP 校验需要的 WebAuthn 实例；未启用时给出中文提示。
fn webauthn<'a>(state: &'a AppState) -> Result<&'a Arc<Webauthn>, AppError> {
    state.webauthn.as_ref().ok_or_else(|| {
        AppError::BadRequest(
            "安全密钥未启用：当前站点没有可用于 WebAuthn 的域名（PUBLIC_BASE_URL 需要配置为域名地址，而不是 IP）".to_string(),
        )
    })
}

fn webauthn_err(e: impl std::fmt::Display) -> AppError {
    AppError::BadRequest(format!("安全密钥操作失败：{e}"))
}

/* ---------- 注册（需会话） ---------- */

pub async fn register_start(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let webauthn = webauthn(&state)?;
    let unique_id = admin_unique_id(&state.pool).await?;
    let existing = load_passkeys(&state.pool).await?;
    let exclude: Vec<Vec<u8>> = existing.iter().map(|k| k.cred_id().clone()).collect();
    let (ccr, registration) = webauthn
        .start_passkey_registration(
            unique_id,
            "admin",
            "博客管理员",
            if exclude.is_empty() { None } else { Some(exclude) },
        )
        .map_err(webauthn_err)?;

    let challenge_id = new_challenge_id();
    {
        let mut store = state
            .passkeys
            .lock()
            .map_err(|_| AppError::internal("passkey challenge lock poisoned"))?;
        store.sweep();
        store.registrations.insert(challenge_id.clone(), (registration, Instant::now()));
    }

    Ok(Json(json!({
        "ok": true,
        "id": challenge_id,
        "publicKey": serde_json::to_value(&ccr.public_key).map_err(AppError::internal)?,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterFinishInput {
    /// register/start 返回的一次性 id
    pub id: String,
    /// 浏览器 create() 返回的凭据（二进制字段为 base64url 字符串）
    pub credential: Value,
    /// 可选备注（如「我的手机」「YubiKey 5C」），默认「安全密钥」
    pub label: Option<String>,
}

pub async fn register_finish(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<RegisterFinishInput>,
) -> Result<impl IntoResponse, AppError> {
    let webauthn = webauthn(&state)?;

    let registration = {
        let mut store = state
            .passkeys
            .lock()
            .map_err(|_| AppError::internal("passkey challenge lock poisoned"))?;
        store.sweep();
        store
            .registrations
            .remove(input.id.trim())
            .map(|(s, _)| s)
            .ok_or_else(|| AppError::BadRequest("注册已过期或不存在，请重新发起".to_string()))?
    };

    let credential: RegisterPublicKeyCredential = serde_json::from_value(input.credential)
        .map_err(|e| AppError::BadRequest(format!("安全密钥返回的数据格式不对：{e}")))?;

    let passkey = webauthn
        .finish_passkey_registration(&credential, &registration)
        .map_err(|e| AppError::BadRequest(format!("安全密钥验证未通过：{e}（请确认密钥与本站匹配，或重试一次）")))?;

    let credential_id = b64u_encode(passkey.cred_id());
    let label = input
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(60).collect::<String>())
        .unwrap_or_else(|| "安全密钥".to_string());
    let passkey_json = serde_json::to_string(&passkey).map_err(AppError::internal)?;

    let inserted = sqlx::query(
        "INSERT INTO webauthn_credentials (credential_id, label, passkey) VALUES (?, ?, ?)
         ON CONFLICT(credential_id) DO NOTHING",
    )
    .bind(&credential_id)
    .bind(&label)
    .bind(&passkey_json)
    .execute(&state.pool)
    .await?
    .rows_affected();
    if inserted == 0 {
        return Err(AppError::Conflict("这枚安全密钥已经注册过了".to_string()));
    }

    Ok(Json(json!({ "ok": true, "id": credential_id, "label": label })))
}

/* ---------- 登录（公开，但签发与密码登录同一会话） ---------- */

pub async fn login_start(
    State(state): State<AppState>,
) -> Result<impl IntoResponse, AppError> {
    let webauthn = webauthn(&state)?;
    let keys = load_passkeys(&state.pool).await?;
    if keys.is_empty() {
        return Err(AppError::BadRequest(
            "还没有注册安全密钥：请先用密码登录，在「设置 → 安全密钥」里注册一枚".to_string(),
        ));
    }

    let (rcr, authentication) = webauthn
        .start_passkey_authentication(&keys)
        .map_err(webauthn_err)?;

    let challenge_id = new_challenge_id();
    {
        let mut store = state
            .passkeys
            .lock()
            .map_err(|_| AppError::internal("passkey challenge lock poisoned"))?;
        store.sweep();
        store.authentications.insert(challenge_id.clone(), (authentication, Instant::now()));
    }

    Ok(Json(json!({
        "ok": true,
        "id": challenge_id,
        "publicKey": serde_json::to_value(&rcr.public_key).map_err(AppError::internal)?,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginFinishInput {
    /// login/start 返回的一次性 id
    pub id: String,
    /// 浏览器 get() 返回的凭据（二进制字段为 base64url 字符串）
    pub credential: Value,
}

pub async fn login_finish(
    State(state): State<AppState>,
    Json(input): Json<LoginFinishInput>,
) -> Result<impl IntoResponse, AppError> {
    {
        let limiter = state
            .login_limiter
            .lock()
            .map_err(|_| AppError::internal("limiter poisoned"))?;
        if limiter.is_limited() {
            return Err(AppError::TooManyRequests);
        }
    }

    let webauthn = webauthn(&state)?;

    let authentication = {
        let mut store = state
            .passkeys
            .lock()
            .map_err(|_| AppError::internal("passkey challenge lock poisoned"))?;
        store.sweep();
        store
            .authentications
            .remove(input.id.trim())
            .map(|(s, _)| s)
            .ok_or_else(|| AppError::BadRequest("登录已过期或不存在，请重新发起".to_string()))?
    };

    let credential: PublicKeyCredential = serde_json::from_value(input.credential)
        .map_err(|e| AppError::BadRequest(format!("安全密钥返回的数据格式不对：{e}")))?;

    let auth_result = match webauthn.finish_passkey_authentication(&credential, &authentication) {
        Ok(res) => res,
        Err(e) => {
            if let Ok(mut limiter) = state.login_limiter.lock() {
                limiter.record_failure();
            }
            return Err(AppError::BadRequest(format!("安全密钥验证未通过：{e}（请重试一次）")));
        }
    };

    // 认证器可能上报了新的计数器 / 备份状态，需要时回写
    if let Ok(rows) = sqlx::query("SELECT credential_id, passkey FROM webauthn_credentials")
        .fetch_all(&state.pool)
        .await
    {
        for row in rows {
            let stored_id: String = row.try_get("credential_id").unwrap_or_default();
            let raw: String = row.try_get("passkey").unwrap_or_default();
            let id_bytes = match b64u_decode(&stored_id) {
                Ok(b) => b,
                Err(_) => continue,
            };
            if id_bytes.as_slice() != auth_result.cred_id().as_slice() {
                continue;
            }
            if let Ok(mut key) = serde_json::from_str::<Passkey>(&raw) {
                if key.update_credential(&auth_result) == Some(true) {
                    if let Ok(json_text) = serde_json::to_string(&key) {
                        let _ = sqlx::query("UPDATE webauthn_credentials SET passkey = ? WHERE credential_id = ?")
                            .bind(json_text)
                            .bind(&stored_id)
                            .execute(&state.pool)
                            .await;
                    }
                }
            }
        }
    }

    if let Ok(mut limiter) = state.login_limiter.lock() {
        limiter.reset();
    }

    // 签发与密码登录完全一致的会话 Cookie
    let token = hex::encode(rand::random::<[u8; 32]>());
    sqlx::query("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))")
        .bind(&token)
        .execute(&state.pool)
        .await?;
    let _ = sqlx::query("DELETE FROM sessions WHERE expires_at <= datetime('now')")
        .execute(&state.pool)
        .await;

    let cookie = session_cookie(&token, state.cfg.cookie_secure);
    Ok((
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(json!({ "ok": true })),
    ))
}

/* ---------- 管理（需会话） ---------- */

/// GET /api/admin/passkeys
pub async fn list_passkeys(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<Json<Value>, AppError> {
    let rows = sqlx::query(
        "SELECT credential_id, label, created_at FROM webauthn_credentials ORDER BY created_at, credential_id",
    )
    .fetch_all(&state.pool)
    .await?;
    let keys: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.try_get::<String, _>("credential_id").unwrap_or_default(),
                "label": row.try_get::<String, _>("label").unwrap_or_else(|_| "安全密钥".to_string()),
                "created_at": row.try_get::<String, _>("created_at").unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(json!({ "ok": true, "keys": keys, "count": keys.len() })))
}

/// DELETE /api/admin/passkeys/{credential_id}
pub async fn delete_passkey(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(credential_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let id = credential_id.trim().to_string();
    // 基本格式校验：base64url 且解码后至少 8 字节
    if b64u_decode(&id).map(|b| b.len()).unwrap_or(0) < 8 {
        return Err(AppError::BadRequest("安全密钥 id 不正确".to_string()));
    }
    let affected = sqlx::query("DELETE FROM webauthn_credentials WHERE credential_id = ?")
        .bind(&id)
        .execute(&state.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(AppError::BadRequest("没有找到这枚安全密钥（可能已被删除）".to_string()));
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn b64u_roundtrip() {
        let raw = [7u8, 200, 33, 0, 255, 16, 99];
        let encoded = b64u_encode(&raw);
        assert!(!encoded.contains('='));
        assert_eq!(b64u_decode(&encoded).unwrap(), raw);
    }

    #[test]
    fn b64u_decode_rejects_garbage() {
        assert!(b64u_decode("!!!").is_err());
    }
}
