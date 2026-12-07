//! 认证相关：`AdminSession` 提取器 + 会话常量。

use crate::{error::AppError, state::AppState};
use axum::{
    extract::FromRequestParts,
    http::{request::Parts, HeaderMap},
};

pub const SESSION_COOKIE: &str = "nebula_admin";
const SESSION_MAX_AGE_SECS: i64 = 60 * 60 * 24 * 7; // 7 天

pub fn session_cookie(token: &str, secure: bool) -> String {
    format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_MAX_AGE_SECS}{}",
        if secure { "; Secure" } else { "" }
    )
}

pub fn clear_session_cookie(secure: bool) -> String {
    format!(
        "{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{}",
        if secure { "; Secure" } else { "" }
    )
}

fn extract_session_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(axum::http::header::COOKIE)?.to_str().ok()?;
    raw.split(';').find_map(|part| {
        let part = part.trim();
        let needle = format!("{SESSION_COOKIE}=");
        part.strip_prefix(needle.as_str()).map(|v| v.to_string())
    })
}

/// 管理端受保护路由的提取器：校验 Cookie 里的会话 token。
pub struct AdminSession {
    pub token: String,
}

impl FromRequestParts<AppState> for AdminSession {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_session_token(&parts.headers).ok_or(AppError::Unauthorized)?;
        let valid: Option<i64> = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sessions WHERE token = ? AND expires_at > datetime('now')",
        )
        .bind(&token)
        .fetch_one(&state.pool)
        .await?;
        if valid == Some(1) {
            Ok(AdminSession { token })
        } else {
            Err(AppError::Unauthorized)
        }
    }
}
