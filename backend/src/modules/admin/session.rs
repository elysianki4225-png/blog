//! 管理端 API（按领域拆分；详见 mod.rs 的 re-export）。

//! 登录 / 登出 / 当前会话。

use crate::{
    db,
    error::AppError,
    settings,
    state::AppState,
};
use axum::{
    extract::State,
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use serde_json::json;

use super::super::auth::{clear_session_cookie, session_cookie, AdminSession};
use crate::models::{LoginInput, SetupFirstInput};

// ---------- 会话 ----------

/// POST /api/admin/login
pub async fn login(
    State(state): State<AppState>,
    Json(input): Json<LoginInput>,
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

    let passwordless = db::admin_passwordless_open(&state.pool).await?;
    let hash: Option<String> =
        db::get_meta(&state.pool, "admin_password_hash").await?;
    // 无密码通道（全新安装首次引导）：直接放行；否则按 argon2 校验
    let ok = if passwordless {
        true
    } else {
        hash.as_deref()
            .map(|h| db::verify_password(&input.password, h))
            .unwrap_or(false)
    };

    if !ok {
        let mut limiter = state
            .login_limiter
            .lock()
            .map_err(|_| AppError::internal("limiter poisoned"))?;
        limiter.record_failure();
        return Err(AppError::Unauthorized);
    }

    if let Ok(mut limiter) = state.login_limiter.lock() {
        limiter.reset();
    }

    let token = hex::encode(rand::random::<[u8; 32]>());
    sqlx::query("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))")
        .bind(&token)
        .execute(&state.pool)
        .await?;
    // 顺带清理过期会话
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

/// POST /api/admin/logout
pub async fn logout(
    State(state): State<AppState>,
    session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    sqlx::query("DELETE FROM sessions WHERE token = ?")
        .bind(&session.token)
        .execute(&state.pool)
        .await?;
    let cookie = clear_session_cookie(state.cfg.cookie_secure);
    Ok((
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(json!({ "ok": true })),
    ))
}

/// GET /api/admin/me —— 会话 + 站点设置摘要（前端向导/主题色引导用）
pub async fn me(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let s = settings::load(&state.pool, &state.cfg).await?;
    let passwordless = db::admin_passwordless_open(&state.pool).await?;
    Ok(Json(json!({
        "ok": true,
        "site_name": s.site_name,
        "accent": s.accent,
        "storage_mode": s.storage_mode,
        "setup_completed": s.setup_completed,
        "passwordless": passwordless,
        "admin_password_set": !passwordless,
    })))
}


// ---------- 首次进入引导 ----------

fn gen_password() -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";
    (0..20)
        .map(|_| ALPHABET[(rand::random::<u8>() as usize) % ALPHABET.len()] as char)
        .collect()
}

async fn upsert_admin_password(pool: &sqlx::SqlitePool, hash: &str) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES ('admin_password_hash', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(hash)
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES ('admin_passwordless', '0')
         ON CONFLICT(key) DO UPDATE SET value = '0'",
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// GET /api/admin/first-run —— 登录页公开探测「是否还需要首次引导」。
/// 无密码通道本来就意味着 /admin 对外不可控，这里不额外泄露更多信息。
pub async fn first_run(
    State(state): State<AppState>,
) -> Result<impl IntoResponse, AppError> {
    let passwordless = db::admin_passwordless_open(&state.pool).await?;
    Ok(Json(json!({ "ok": true, "passwordless": passwordless })))
}

/// POST /api/admin/setup-first —— 首次进入的二选一（仅无密码通道开启时可用）：
///   mode=open     不设密码直接进入（通道保持开启，前端持续显示不安全提醒）
///   mode=generate 自动生成一枚 20 位密码并返回这一次；之后通道关闭
///   mode=set      手动设置密码（≥8 位）；之后通道关闭
/// 任一模式关闭通道后，本接口即返回 400，后续只能走「设置 → 修改密码」。
pub async fn setup_first(
    State(state): State<AppState>,
    Json(input): Json<SetupFirstInput>,
) -> Result<Json<serde_json::Value>, AppError> {
    let passwordless = db::admin_passwordless_open(&state.pool).await?;
    if !passwordless {
        return Err(AppError::BadRequest(
            "管理员密码已设置；如需修改请到「设置 → 修改密码」".to_string(),
        ));
    }
    match input.mode.as_str() {
        "open" => Ok(Json(json!({ "ok": true, "passwordless": true }))),
        "generate" => {
            let password = gen_password();
            let hash = db::hash_password(&password)?;
            upsert_admin_password(&state.pool, &hash).await?;
            Ok(Json(json!({ "ok": true, "password": password, "passwordless": false })))
        }
        "set" => {
            let pw = input
                .password
                .unwrap_or_default()
                .trim()
                .to_string();
            if pw.len() < 8 {
                return Err(AppError::BadRequest("密码至少需要 8 个字符".to_string()));
            }
            let hash = db::hash_password(&pw)?;
            upsert_admin_password(&state.pool, &hash).await?;
            Ok(Json(json!({ "ok": true, "passwordless": false })))
        }
        other => Err(AppError::BadRequest(format!(
            "mode 只能是 open | generate | set（收到 {other}）"
        ))),
    }
}
