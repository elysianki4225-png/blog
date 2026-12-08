//! 管理端 API（按领域拆分；详见 mod.rs 的 re-export）。

//! 修改密码（吊销其它会话，保留当前）。

use crate::{
    db,
    error::AppError,
    state::AppState,
};
use axum::{extract::State, response::IntoResponse, Json};
use serde_json::json;

use super::super::auth::AdminSession;
use crate::models::PasswordInput;

/// POST /api/admin/password
pub async fn change_password(
    State(state): State<AppState>,
    session: AdminSession,
    Json(input): Json<PasswordInput>,
) -> Result<Json<serde_json::Value>, AppError> {
    if input.next.len() < 8 {
        return Err(AppError::BadRequest("新密码至少 8 个字符".to_string()));
    }
    let hash: Option<String> = db::get_meta(&state.pool, "admin_password_hash").await?;
    let ok = hash
        .as_deref()
        .map(|h| db::verify_password(&input.current, h))
        .unwrap_or(false);
    if !ok {
        return Err(AppError::BadRequest("当前密码不正确".to_string()));
    }
    let new_hash = db::hash_password(&input.next)?;
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES ('admin_password_hash', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(&new_hash)
    .execute(&state.pool)
    .await?;
    // 修改密码后吊销其它会话，保留当前会话。
    sqlx::query("DELETE FROM sessions WHERE token != ?")
        .bind(&session.token)
        .execute(&state.pool)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

