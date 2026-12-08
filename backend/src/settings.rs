//! 站点设置与图片存储设置（meta 键值表 + JSON 落盘，整站唯一配置）。
//!
//! - 站点名 / 主题主色：`site_name` / `site_accent`（纯文本，供 /api/health 与前端展示）
//! - 存储：`storage_mode`(disk|telegram) / `tg_bot_token` / `tg_chat_id`（仅服务端可见）
//! - 首次向导：`setup_completed` = "1"
//! - 域名：见 domain.rs（`domain_config` JSON）

use crate::{config::{is_hex_color, Config}, db::get_meta, error::AppError};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

pub const DEFAULT_ACCENT: &str = "#0b57d0";

/// 对外输出的站点设置（token 只回传是否已配置，不回传本体）。
#[derive(Debug, Clone, Serialize)]
pub struct SiteSettingsView {
    pub site_name: String,
    pub accent: String,
    pub storage_mode: String,
    pub tg_chat_id: String,
    pub tg_bot_token_set: bool,
    pub tg_bot_token_hint: String,
    pub setup_completed: bool,
}

/// 内部使用的完整视图（含 token，仅服务端）。
#[derive(Debug, Clone)]
pub struct SiteSettings {
    pub site_name: String,
    pub accent: String,
    pub storage_mode: String,
    pub tg_bot_token: String,
    pub tg_chat_id: String,
    pub setup_completed: bool,
}

#[derive(Debug, Deserialize)]
pub struct UpdateSiteInput {
    pub site_name: Option<String>,
    pub accent: Option<String>,
    pub storage_mode: Option<String>,
    /// Some("") = 清除 token；Some(non-empty) = 覆盖；None = 不动。
    pub tg_bot_token: Option<String>,
    pub tg_chat_id: Option<String>,
    pub setup_completed: Option<bool>,
}

async fn set_meta(pool: &SqlitePool, key: &str, value: &str) -> Result<(), AppError> {
    sqlx::query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key)
        .bind(value)
        .execute(pool)
        .await?;
    Ok(())
}

/// 首次启动写入缺省值（不覆盖已有值）。
pub async fn ensure_site_defaults(pool: &SqlitePool, cfg: &Config) -> Result<(), AppError> {
    if get_meta(pool, "site_name").await?.is_none() {
        set_meta(pool, "site_name", &cfg.site_name).await?;
    }
    if get_meta(pool, "site_accent").await?.is_none() {
        set_meta(pool, "site_accent", &cfg.site_accent).await?;
    }
    if get_meta(pool, "storage_mode").await?.is_none() {
        set_meta(pool, "storage_mode", "disk").await?;
    }
    Ok(())
}

pub async fn load(pool: &SqlitePool, cfg: &Config) -> Result<SiteSettings, AppError> {
    Ok(SiteSettings {
        site_name: get_meta(pool, "site_name").await?.unwrap_or_else(|| cfg.site_name.clone()),
        accent: get_meta(pool, "site_accent").await?.unwrap_or_else(|| cfg.site_accent.clone()),
        storage_mode: get_meta(pool, "storage_mode").await?.unwrap_or_else(|| "disk".into()),
        tg_bot_token: get_meta(pool, "tg_bot_token").await?.unwrap_or_default(),
        tg_chat_id: get_meta(pool, "tg_chat_id").await?.unwrap_or_default(),
        setup_completed: get_meta(pool, "setup_completed").await?.as_deref() == Some("1"),
    })
}

pub fn view(s: &SiteSettings) -> SiteSettingsView {
    let token = s.tg_bot_token.trim();
    let hint = if token.len() > 6 {
        format!("••••••{}", &token[token.len() - 4..])
    } else if !token.is_empty() {
        "••••••".to_string()
    } else {
        String::new()
    };
    SiteSettingsView {
        site_name: s.site_name.clone(),
        accent: s.accent.clone(),
        storage_mode: s.storage_mode.clone(),
        tg_chat_id: s.tg_chat_id.clone(),
        tg_bot_token_set: !token.is_empty(),
        tg_bot_token_hint: hint,
        setup_completed: s.setup_completed,
    }
}

/// 应用更新（先校验，全部合法才写库）。
pub async fn apply(pool: &SqlitePool, cfg: &Config, input: UpdateSiteInput) -> Result<SiteSettings, AppError> {
    let mut cur = load(pool, cfg).await?;

    if let Some(name) = input.site_name {
        let name = name.trim().to_string();
        if name.is_empty() || name.chars().count() > 80 {
            return Err(AppError::BadRequest("站点名不能为空且不超过 80 个字符".into()));
        }
        cur.site_name = name;
    }
    if let Some(accent) = input.accent {
        let accent = accent.trim().to_lowercase();
        if !is_hex_color(&accent) {
            return Err(AppError::BadRequest("主题色需要 #RRGGBB 形式".into()));
        }
        cur.accent = accent;
    }
    if let Some(mode) = input.storage_mode {
        if mode != "disk" && mode != "telegram" {
            return Err(AppError::BadRequest("storage_mode 只能是 disk 或 telegram".into()));
        }
        cur.storage_mode = mode;
    }
    if let Some(token) = input.tg_bot_token {
        cur.tg_bot_token = token.trim().to_string();
    }
    if let Some(chat) = input.tg_chat_id {
        cur.tg_chat_id = chat.trim().to_string();
    }
    if let Some(done) = input.setup_completed {
        cur.setup_completed = done;
    }

    // telegram 模式必须具备 token + chat_id，否则前台上传必然失败
    if cur.storage_mode == "telegram" && (cur.tg_bot_token.is_empty() || cur.tg_chat_id.is_empty()) {
        return Err(AppError::BadRequest("Telegram 存储需要 Bot Token 和 Chat ID".into()));
    }

    set_meta(pool, "site_name", &cur.site_name).await?;
    set_meta(pool, "site_accent", &cur.accent).await?;
    set_meta(pool, "storage_mode", &cur.storage_mode).await?;
    set_meta(pool, "tg_bot_token", &cur.tg_bot_token).await?;
    set_meta(pool, "tg_chat_id", &cur.tg_chat_id).await?;
    set_meta(pool, "setup_completed", if cur.setup_completed { "1" } else { "0" }).await?;
    Ok(cur)
}
