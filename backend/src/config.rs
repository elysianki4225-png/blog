//! 配置加载：全部来自环境变量，systemd 通过 EnvironmentFile 注入。

use std::net::SocketAddr;

#[derive(Clone, Debug)]
pub struct Config {
    /// 后端监听地址，默认仅监听回环，由 Nginx 反代对外。
    pub bind: SocketAddr,
    /// SQLite 连接串，例如 sqlite:/var/lib/blog/blog.db
    pub database_url: String,
    /// 前端静态文件根目录（docs/），其下须包含 blog/ admin/ shared/
    pub static_dir: String,
    /// 站点对外的基础 URL（用于 RSS/分享链接），例如 https://blog.example.com
    pub public_base_url: String,
    /// 站点名（RSS 标题、/api/health 带回，前端展示）。默认为“我的博客”。
    pub site_name: String,
    /// 会话 Cookie 是否加 Secure 标记（HTTPS 部署时为 true）
    pub cookie_secure: bool,
    /// 站点主题主色（仅首次启动写入 meta，之后由管理后台修改）。
    pub site_accent: String,
    /// 图片上传目录（disk 模式落盘处），例如 /var/lib/blog/uploads
    pub upload_dir: String,
    /// 全文搜索（FTS5）开关，默认开；置 0/false/off 关闭（正文不进 FTS 明文索引）。
    pub fts_enabled: bool,
    /// 仅在首次启动、数据库里还没有管理员时使用：明文密码，会被哈希后入库。
    /// 入库之后该变量即被忽略（部署脚本会在健康检查通过后把它从 env 文件删除）。
    pub admin_password: Option<String>,
    /// 非空时，启动即把明文密码设为新的管理员密码（用于部署脚本 --reset-password）。
    pub reset_admin_password: Option<String>,
    /// 部署脚本探测到的服务器所在地（cn | intl | unknown）。仅用于管理员 UI 提示，TG 代理仍按需由你配置。
    pub tg_network: String,
    /// 部署脚本探测到的 Telegram 直连结果（ok | fail | unknown）。仅用于管理员 UI 提示。
    pub tg_direct: String,
}

/// #RRGGBB 校验。
pub fn is_hex_color(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() == 7 && b[0] == b'#' && b[1..].iter().all(|c| c.is_ascii_hexdigit())
}

impl Config {
    pub fn from_env() -> Self {
        let bind = std::env::var("BIND")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| SocketAddr::from(([127, 0, 0, 1], 8080)));

        let database_url =
            std::env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite:blog.db".to_string());

        let static_dir = std::env::var("STATIC_DIR").unwrap_or_else(|_| "docs".to_string());

        let public_base_url = std::env::var("PUBLIC_BASE_URL")
            .unwrap_or_else(|_| "http://localhost:8080".to_string())
            .trim_end_matches('/')
            .to_string();

        let site_name = std::env::var("SITE_NAME")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "我的博客".to_string());

        let site_accent = std::env::var("ACCENT")
            .ok()
            .map(|v| v.trim().to_lowercase())
            .filter(|v| is_hex_color(v))
            .unwrap_or_else(|| crate::settings::DEFAULT_ACCENT.to_string());

        let fts_enabled = std::env::var("FTS_ENABLED")
            .map(|v| !(v == "0" || v.eq_ignore_ascii_case("false") || v.eq_ignore_ascii_case("off")))
            .unwrap_or(true);

        let upload_dir = std::env::var("UPLOAD_DIR")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "data/uploads".to_string());

        let cookie_secure = std::env::var("COOKIE_SECURE")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        let admin_password = std::env::var("ADMIN_PASSWORD").ok().filter(|s| !s.is_empty());
        let reset_admin_password = std::env::var("RESET_ADMIN_PASSWORD")
            .ok()
            .filter(|s| !s.is_empty());

        let tg_network = std::env::var("BLOG_TG_NETWORK")
            .map(|v| v.trim().to_lowercase())
            .ok()
            .filter(|v| matches!(v.as_str(), "cn" | "intl" | "unknown"))
            .unwrap_or_else(|| "unknown".to_string());
        let tg_direct = std::env::var("BLOG_TG_DIRECT")
            .map(|v| v.trim().to_lowercase())
            .ok()
            .filter(|v| matches!(v.as_str(), "ok" | "fail" | "unknown"))
            .unwrap_or_else(|| "unknown".to_string());

        Self {
            bind,
            database_url,
            static_dir,
            public_base_url,
            site_name,
            site_accent,
            upload_dir,
            fts_enabled,
            cookie_secure,
            admin_password,
            reset_admin_password,
            tg_network,
            tg_direct,
        }
    }
}
