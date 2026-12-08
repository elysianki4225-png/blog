//! 站点设置与图片存储设置（meta 键值表 + JSON 落盘，整站唯一配置）。
//!
//! - 站点名 / 主题主色：`site_name` / `site_accent`（纯文本，供 /api/health 与前端展示）
//! - 存储：`storage_mode`(disk|telegram) / `tg_bot_token` / `tg_chat_id`（仅服务端可见）
//! - 首次向导：`setup_completed` = "1"
//! - 个人资料：`profile_name` / `profile_bio` / `profile_avatar_url`（抽屉展示，空 = 默认：站点名 + 占位简介 + 首字头像）
//! - 社交链接：`site_social_{github,telegram,email,qq}_{url,on}`（抽屉底部图标；关闭或留空即隐藏）
//! - 域名：见 domain.rs（`domain_config` JSON）

use crate::{config::{is_hex_color, Config}, db::get_meta, error::AppError};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

pub const DEFAULT_ACCENT: &str = "#0b57d0";

/// 页脚 / 关于页的社交链接（仅这四枚：GitHub / Telegram / 邮箱 / QQ）。
/// 每项：一个 URL（邮箱可写裸地址，前端自动补 mailto:）+ 一个开关；关闭或留空就不显示。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SocialLink {
    pub url: String,
    pub on: bool,
}

impl Default for SocialLink {
    fn default() -> Self {
        Self { url: String::new(), on: false }
    }
}

impl SocialLink {
    /// 校验并归一化：去空白、限长；含 scheme 的必须是 http(s)/mailto/tencent；邮箱裸地址原样放过。
    fn validated(input: &str) -> Result<String, AppError> {
        let v = input.trim().to_string();
        if v.chars().count() > 300 {
            return Err(AppError::BadRequest("社交链接过长（最多 300 字符）".into()));
        }
        if let Some(pos) = v.find("://") {
            let scheme = &v[..pos];
            let ok = matches!(scheme, "http" | "https" | "mailto" | "tencent" | "tg");
            if !ok {
                return Err(AppError::BadRequest(
                    "社交链接只支持 http(s)://、mailto:、tencent://、tg://（或直接填邮箱地址）".into(),
                ));
            }
        }
        Ok(v)
    }
}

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
    pub socials: SocialLinks,
    pub profile_name: String,
    pub profile_bio: String,
    pub profile_avatar_url: String,
}

/// 四枚社交链接。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialLinks {
    pub github: SocialLink,
    pub telegram: SocialLink,
    pub email: SocialLink,
    pub qq: SocialLink,
}

impl Default for SocialLinks {
    fn default() -> Self {
        Self {
            github: SocialLink::default(),
            telegram: SocialLink::default(),
            email: SocialLink::default(),
            qq: SocialLink::default(),
        }
    }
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
    pub socials: SocialLinks,
    pub profile_name: String,
    pub profile_bio: String,
    pub profile_avatar_url: String,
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
    pub profile_name: Option<String>,
    pub profile_bio: Option<String>,
    /// 空字符串 = 恢复默认头像；允许 /api/media/<sha>.<ext> 内部路径或 http(s):// 外链
    pub profile_avatar_url: Option<String>,
    pub social_github_url: Option<String>,
    pub social_github_on: Option<bool>,
    pub social_telegram_url: Option<String>,
    pub social_telegram_on: Option<bool>,
    pub social_email_url: Option<String>,
    pub social_email_on: Option<bool>,
    pub social_qq_url: Option<String>,
    pub social_qq_on: Option<bool>,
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

async fn load_socials(pool: &SqlitePool) -> Result<SocialLinks, AppError> {
    async fn item(pool: &SqlitePool, key: &str) -> Result<SocialLink, AppError> {
        let url = get_meta(pool, &format!("site_social_{key}_url")).await?.unwrap_or_default();
        let on = get_meta(pool, &format!("site_social_{key}_on")).await?.as_deref() == Some("1");
        Ok(SocialLink { url, on })
    }
    Ok(SocialLinks {
        github: item(pool, "github").await?,
        telegram: item(pool, "telegram").await?,
        email: item(pool, "email").await?,
        qq: item(pool, "qq").await?,
    })
}

pub async fn load(pool: &SqlitePool, cfg: &Config) -> Result<SiteSettings, AppError> {
    Ok(SiteSettings {
        site_name: get_meta(pool, "site_name").await?.unwrap_or_else(|| cfg.site_name.clone()),
        accent: get_meta(pool, "site_accent").await?.unwrap_or_else(|| cfg.site_accent.clone()),
        storage_mode: get_meta(pool, "storage_mode").await?.unwrap_or_else(|| "disk".into()),
        tg_bot_token: get_meta(pool, "tg_bot_token").await?.unwrap_or_default(),
        tg_chat_id: get_meta(pool, "tg_chat_id").await?.unwrap_or_default(),
        setup_completed: get_meta(pool, "setup_completed").await?.as_deref() == Some("1"),
        socials: load_socials(pool).await?,
        profile_name: get_meta(pool, "profile_name").await?.unwrap_or_default(),
        profile_bio: get_meta(pool, "profile_bio").await?.unwrap_or_default(),
        profile_avatar_url: get_meta(pool, "profile_avatar_url").await?.unwrap_or_default(),
    })
}

/// 头像地址校验：空（恢复默认）| /api/media/<sha>.<ext> | http(s)://（≤300 字符）
fn validated_avatar(input: &str) -> Result<String, AppError> {
    let v = input.trim().to_string();
    if v.is_empty() {
        return Ok(v);
    }
    if v.chars().count() > 300 {
        return Err(AppError::BadRequest("头像地址过长（最多 300 字符）".into()));
    }
    let ok_internal = v.starts_with("/api/media/");
    let ok_remote = v
        .find("://")
        .map(|pos| matches!(&v[..pos], "http" | "https"))
        .unwrap_or(false);
    if !ok_internal && !ok_remote {
        return Err(AppError::BadRequest("头像只支持 /api/media/ 内部路径或 http(s):// 外链（或清空恢复默认）".into()));
    }
    Ok(v)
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
        socials: s.socials.clone(),
        profile_name: s.profile_name.clone(),
        profile_bio: s.profile_bio.clone(),
        profile_avatar_url: s.profile_avatar_url.clone(),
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
    if let Some(name) = input.profile_name {
        let name = name.trim().to_string();
        if name.chars().count() > 40 {
            return Err(AppError::BadRequest("名字最多 40 个字符".into()));
        }
        cur.profile_name = name;
    }
    if let Some(bio) = input.profile_bio {
        let bio = bio.trim().to_string();
        if bio.chars().count() > 140 {
            return Err(AppError::BadRequest("简介最多 140 个字符".into()));
        }
        cur.profile_bio = bio;
    }
    if let Some(avatar) = input.profile_avatar_url {
        cur.profile_avatar_url = validated_avatar(&avatar)?;
    }

    // 页脚社交链接（GitHub / Telegram / 邮箱 / QQ）：可开关、可清空
    macro_rules! social_field {
        ($key:ident, $url_field:ident, $on_field:ident) => {
            if let Some(url) = input.$url_field {
                cur.socials.$key.url = SocialLink::validated(&url)?;
            }
            if let Some(on) = input.$on_field {
                cur.socials.$key.on = on;
            }
        };
    }
    social_field!(github, social_github_url, social_github_on);
    social_field!(telegram, social_telegram_url, social_telegram_on);
    social_field!(email, social_email_url, social_email_on);
    social_field!(qq, social_qq_url, social_qq_on);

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
    set_meta(pool, "profile_name", &cur.profile_name).await?;
    set_meta(pool, "profile_bio", &cur.profile_bio).await?;
    set_meta(pool, "profile_avatar_url", &cur.profile_avatar_url).await?;
    for (key, link) in [
        ("github", &cur.socials.github),
        ("telegram", &cur.socials.telegram),
        ("email", &cur.socials.email),
        ("qq", &cur.socials.qq),
    ] {
        set_meta(pool, &format!("site_social_{key}_url"), &link.url).await?;
        set_meta(pool, &format!("site_social_{key}_on"), if link.on { "1" } else { "0" }).await?;
    }
    Ok(cur)
}
