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
use crate::models::LoginInput;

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

    let hash: Option<String> =
        db::get_meta(&state.pool, "admin_password_hash").await?;
    let ok = hash
        .as_deref()
        .map(|h| db::verify_password(&input.password, h))
        .unwrap_or(false);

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
    Ok(Json(json!({
        "ok": true,
        "site_name": s.site_name,
        "accent": s.accent,
        "storage_mode": s.storage_mode,
        "setup_completed": s.setup_completed,
    })))
}

