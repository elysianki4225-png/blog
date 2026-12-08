//! 管理端站点/存储设置。
//!
//! - GET  /api/admin/settings            —— 站点 + 存储设置视图（token 只回 "已设置/提示")
//! - PUT  /api/admin/settings            —— 更新（先校验后写）
//! - POST /api/admin/settings/test-telegram —— 探测 TG Bot / Chat（只读）

use crate::{
    error::AppError,
    settings::{self, UpdateSiteInput},
    state::AppState,
    storage,
};
use axum::{
    extract::State,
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
    let (bot, chat) = storage::tg_probe(&state.pool, &token, &chat_id).await?;
    Ok(Json(json!({ "ok": true, "bot": bot, "chat": chat })))
}

