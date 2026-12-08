//! 域名 / CDN（Cloudflare 小黄云）绑定：校验 + Nginx 配置生成 + 特权应用。
//!
//! 与 n-ui 对齐的设置模型（用户面板 + 管理面板双入口，可独立回源）：
//! - mode: domain | ip；userHost；adminHost（留空 = 与用户端共域名、走 /admin/ 路径）
//! - cdn: none | cloudflare | custom；cidnName；sslMode: auto(cdn=none)|flexible|full|strict（即「三种加密规则」）
//! - cfHttpPort / cfHttpsPort（Cloudflare 橙云仅放行特定回源端口，前端提供快选）
//! - realIpHeader；cfOnly（仅允许 CF 节点回源，Nginx allow/deny 实现）
//! - adminOrigin: 管理端独立配置（端口/CDN/证书/防火墙策略），与用户端互不影响
//!
//! 安全模型：后端以低权限运行，只能「写请求 + 调用 sudo 助手」；助手（root）负责校验、
//! 备份、写入 /etc/nginx/sites-available/blog、nginx -t、reload，失败即回滚并回报。

use crate::{config::Config, db::get_meta, error::AppError};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

/// Cloudflare 橙云回源允许的常见端口（用于校验提示；橙云不放行其它端口）。
pub const CF_HTTP_PORTS: &[u16] = &[80, 8080, 8880, 2052, 2082, 2086, 2095];
pub const CF_HTTPS_PORTS: &[u16] = &[443, 2053, 2083, 2087, 2096, 8443];

/// Cloudflare 节点网段（公开数据）。
pub const CF_V4: &[&str] = &[
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
    "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
    "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];
pub const CF_V6: &[&str] = &[
    "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
    "2a06:98c0::/29", "2c0f:f248::/32",
];

fn default_http() -> u16 { 80 }
fn default_https() -> u16 { 443 }

/// 单一入口（用户端 / 管理端）的 CDN 回源配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginConfig {
    pub cdn: String,          // none | cloudflare | custom
    #[serde(default)]
    pub cdn_name: String,
    pub ssl_mode: String,     // auto | flexible | full | strict
    #[serde(default = "default_http")]
    pub cf_http_port: u16,
    #[serde(default = "default_https")]
    pub cf_https_port: u16,
    #[serde(default = "default_real_ip")]
    pub real_ip_header: String,
    #[serde(default)]
    pub cf_only: bool,
}

fn default_real_ip() -> String { "cf-connecting-ip".to_string() }

impl Default for OriginConfig {
    fn default() -> Self {
        Self {
            cdn: "none".into(),
            cdn_name: String::new(),
            ssl_mode: "auto".into(),
            cf_http_port: 80,
            cf_https_port: 443,
            real_ip_header: default_real_ip(),
            cf_only: false,
        }
    }
}

/// 完整域名配置（存 meta.domain_config，JSON）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainSettings {
    pub mode: String,                 // domain | ip
    pub user_host: String,
    #[serde(default)]
    pub admin_host: String,           // '' = 与用户端共用，走 /admin/ 路径
    #[serde(default)]
    pub cdn: String,
    #[serde(default)]
    pub cdn_name: String,
    #[serde(default = "default_ssl")]
    pub ssl_mode: String,
    #[serde(default = "default_http")]
    pub cf_http_port: u16,
    #[serde(default = "default_https")]
    pub cf_https_port: u16,
    #[serde(default = "default_real_ip")]
    pub real_ip_header: String,
    #[serde(default)]
    pub cf_only: bool,
    /// 管理端独立回源（「为管理员面板单独配置」）；None = 继承用户端。
    #[serde(default)]
    pub admin_origin: Option<OriginConfig>,
}

fn default_ssl() -> String { "auto".to_string() }

impl Default for DomainSettings {
    fn default() -> Self {
        Self {
            mode: "domain".into(),
            user_host: String::new(),
            admin_host: String::new(),
            cdn: "none".into(),
            cdn_name: String::new(),
            ssl_mode: "auto".into(),
            cf_http_port: 80,
            cf_https_port: 443,
            real_ip_header: default_real_ip(),
            cf_only: false,
            admin_origin: None,
        }
    }
}

pub fn is_valid_host(host: &str) -> bool {
    let h = host.trim().to_lowercase();
    if h.is_empty() || h.len() > 253 {
        return false;
    }
    let labels: Vec<&str> = h.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        let bytes = label.as_bytes();
        if bytes[0] == b'-' || bytes[bytes.len() - 1] == b'-' {
            return false;
        }
        if !bytes.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-') {
            return false;
        }
    }
    match labels.last() {
        Some(tld) => tld.len() >= 2 && tld.bytes().all(|c| c.is_ascii_alphabetic()),
        None => false,
    }
}

const CDNS: [&str; 3] = ["none", "cloudflare", "custom"];
const SSL_MODES: [&str; 4] = ["auto", "flexible", "full", "strict"];
const IP_HEADERS: [&str; 4] = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip"];

/// 校验 + 规范化；返回 (规范化配置, 警告列表)。
pub fn normalize(input: &DomainSettings, backend_port: u16) -> Result<(DomainSettings, Vec<String>), AppError> {
    let mut warnings: Vec<String> = Vec::new();
    let mut s = input.clone();

    s.user_host = s.user_host.trim().to_lowercase();
    s.admin_host = s.admin_host.trim().to_lowercase();
    if s.mode != "ip" {
        s.mode = "domain".into();
    }
    if !is_valid_host(&s.user_host) {
        return Err(AppError::BadRequest(format!("无效的用户端域名：{}", s.user_host)));
    }
    if s.admin_host == s.user_host {
        s.admin_host = String::new(); // 同名 = 共用 /admin/ 路径
    }
    if !s.admin_host.is_empty() && !is_valid_host(&s.admin_host) {
        return Err(AppError::BadRequest(format!("无效的管理端域名：{}", s.admin_host)));
    }
    if !CDNS.contains(&s.cdn.as_str()) {
        s.cdn = "none".into();
    }
    if s.cdn != "none" && s.mode == "ip" {
        s.mode = "domain".into();
        warnings.push("CDN 代理必须使用域名，已自动切换为域名模式".into());
    }
    s.cdn_name = s.cdn_name.trim().chars().take(40).collect();
    if s.cdn_name.is_empty() {
        s.cdn_name = match s.cdn.as_str() {
            "cloudflare" => "Cloudflare".into(),
            "custom" => "第三方 CDN".into(),
            _ => String::new(),
        };
    }

    // 端口规范化 + 冲突检查
    if !SSL_MODES.contains(&s.ssl_mode.as_str()) {
        s.ssl_mode = if s.cdn == "none" { "auto".into() } else { "flexible".into() };
    }
    if s.cdn == "none" {
        s.ssl_mode = "auto".into();
        s.cf_http_port = 80;
        s.cf_https_port = 443;
    } else {
        if s.ssl_mode == "auto" {
            s.ssl_mode = "flexible".into();
        }
        if s.cf_http_port == s.cf_https_port {
            return Err(AppError::BadRequest("回源 HTTP 与 HTTPS 端口不能相同".into()));
        }
    }
    if s.cf_http_port == 0 || s.cf_https_port == 0 {
        return Err(AppError::BadRequest("端口必须为 1–65535".into()));
    }
    if s.cf_http_port == backend_port || s.cf_https_port == backend_port {
        return Err(AppError::BadRequest(format!("回源端口不能占用后端服务端口 {backend_port}")));
    }
    if s.cdn == "cloudflare" {
        if !CF_HTTP_PORTS.contains(&s.cf_http_port) {
            warnings.push(format!("CF 橙云不放行 HTTP {}（常见可用：{:?}）——除非使用 Spectrum/企业版，否则请改端口", s.cf_http_port, CF_HTTP_PORTS));
        }
        if !CF_HTTPS_PORTS.contains(&s.cf_https_port) {
            warnings.push(format!("CF 橙云不放行 HTTPS {}（常见可用：{:?}）——除非使用 Spectrum/企业版，否则请改端口", s.cf_https_port, CF_HTTPS_PORTS));
        }
    }
    if !IP_HEADERS.contains(&s.real_ip_header.as_str()) {
        s.real_ip_header = if s.cdn == "cloudflare" { "cf-connecting-ip".into() } else { "x-forwarded-for".into() };
    }

    // 管理端独立回源
    if let Some(admin) = &mut s.admin_origin {
        if s.admin_host.is_empty() {
            return Err(AppError::BadRequest("管理端独立回源需要填写不同的管理端域名".into()));
        }
        if !CDNS.contains(&admin.cdn.as_str()) {
            admin.cdn = "none".into();
        }
        if !SSL_MODES.contains(&admin.ssl_mode.as_str()) {
            admin.ssl_mode = if admin.cdn == "none" { "auto".into() } else { "flexible".into() };
        }
        if admin.cdn == "none" {
            admin.ssl_mode = "auto".into();
            admin.cf_http_port = 80;
            admin.cf_https_port = 443;
        }
        admin.cdn_name = admin.cdn_name.trim().chars().take(40).collect();
        if admin.cdn_name.is_empty() && admin.cdn != "none" {
            admin.cdn_name = if admin.cdn == "cloudflare" { "Cloudflare".into() } else { "第三方 CDN".into() };
        }
        if admin.cf_http_port == 0 || admin.cf_https_port == 0 {
            return Err(AppError::BadRequest("管理端端口必须为 1–65535".into()));
        }
        if admin.cf_http_port == admin.cf_https_port {
            return Err(AppError::BadRequest("管理端回源 HTTP 与 HTTPS 端口不能相同".into()));
        }
        if admin.cf_http_port == backend_port || admin.cf_https_port == backend_port {
            return Err(AppError::BadRequest(format!("管理端回源端口不能占用后端服务端口 {backend_port}")));
        }
        if !IP_HEADERS.contains(&admin.real_ip_header.as_str()) {
            admin.real_ip_header = if admin.cdn == "cloudflare" { "cf-connecting-ip".into() } else { "x-forwarded-for".into() };
        }
        // 用户/管理两端不能用同端口站同协议
        let pairs = [
            (s.cf_http_port, admin.cf_http_port, "HTTP"),
            (s.cf_https_port, admin.cf_https_port, "HTTPS"),
        ];
        for (u, a, proto) in pairs {
            if u == a {
                return Err(AppError::BadRequest(format!("用户端与管理端的 {proto} 回源端口冲突（{u}）")));
            }
        }
        // 跨协议也不允许同号端口占用
        for u in [s.cf_http_port, s.cf_https_port] {
            for a in [admin.cf_http_port, admin.cf_https_port] {
                if u == a {
                    return Err(AppError::BadRequest(format!("用户端与管理端回源端口冲突（{u}）")));
                }
            }
        }
        if admin.cdn == "cloudflare" {
            if !CF_HTTP_PORTS.contains(&admin.cf_http_port) {
                warnings.push(format!("管理端：CF 橙云不放行 HTTP {}", admin.cf_http_port));
            }
            if !CF_HTTPS_PORTS.contains(&admin.cf_https_port) {
                warnings.push(format!("管理端：CF 橙云不放行 HTTPS {}", admin.cf_https_port));
            }
        }
        if admin.ssl_mode == "strict" {
            warnings.push("管理端 Strict 需要有效 Origin CA 证书（可上传，或填 CF API Token 自动签发）".into());
        }
    }

    if s.ssl_mode == "strict" {
        warnings.push("Strict 需要受信源站证书（如 Cloudflare Origin CA），否则回源失败".into());
    }
    if s.ssl_mode == "flexible" {
        warnings.push("Flexible 回源为 HTTP，源站不跳转 HTTPS（避免重定向循环）".into());
    }
    if s.cf_only && s.cdn != "cloudflare" {
        warnings.push("仅允许 CF 节点回源仅在 Cloudflare 模式下生效".into());
    }
    Ok((s, warnings))
}

/// 读取已持久化的域名配置；没有则返回默认。
pub async fn load(pool: &SqlitePool) -> Result<DomainSettings, AppError> {
    let raw = get_meta(pool, "domain_config").await?;
    match raw {
        Some(text) => Ok(serde_json::from_str(&text).unwrap_or_default()),
        None => Ok(DomainSettings::default()),
    }
}

pub async fn save(pool: &SqlitePool, cfg: &DomainSettings) -> Result<(), AppError> {
    let text = serde_json::to_string(cfg).map_err(AppError::internal)?;
    sqlx::query("INSERT INTO meta (key, value) VALUES ('domain_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(&text)
        .execute(pool)
        .await?;
    Ok(())
}

/// 生成的 Nginx 配置。路径规则：
/// - cdn=none：/etc/letsencrypt/live/<host>/fullchain.pem（certbot 签发）
/// - 其它：/var/lib/blog/certs/<which>.pem|key（自签或上传/自动签发的 Origin CA）
fn cert_paths(host: &str, which: &str, cdn: &str) -> (String, String) {
    if cdn == "none" {
        (
            format!("/etc/letsencrypt/live/{host}/fullchain.pem"),
            format!("/etc/letsencrypt/live/{host}/privkey.pem"),
        )
    } else {
        (
            format!("/var/lib/blog/certs/{which}.pem"),
            format!("/var/lib/blog/certs/{which}.key"),
        )
    }
}

fn proxy_headers(real_ip_header: &str, cloudflare: bool) -> Vec<String> {
    let mut lines = vec![
        "    proxy_set_header Host $host;".to_string(),
        "    proxy_set_header X-Real-IP $remote_addr;".to_string(),
        "    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;".to_string(),
        "    proxy_set_header X-Forwarded-Proto $scheme;".to_string(),
        "    proxy_set_header X-Forwarded-Host $host;".to_string(),
    ];
    if cloudflare {
        // 仅当对端是 CF 节点时才信任该头（set_real_ip_from 保证）
        lines.push("    proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;".to_string());
        let _ = real_ip_header;
    }
    lines
}

fn security_headers(hsts: bool) -> Vec<String> {
    let mut lines = vec![
        "    add_header X-Content-Type-Options \"nosniff\" always;".to_string(),
        "    add_header Referrer-Policy \"no-referrer\" always;".to_string(),
    ];
    if hsts {
        lines.push("    add_header Strict-Transport-Security \"max-age=31536000; includeSubDomains\" always;".to_string());
    }
    lines
}

fn cf_allow_block() -> Vec<String> {
    let mut lines = Vec::new();
    for range in CF_V4 {
        lines.push(format!("        allow {range};"));
    }
    for range in CF_V6 {
        lines.push(format!("        allow {range};"));
    }
    lines.push("        deny all;".to_string());
    lines
}

fn render_endpoint(
    out: &mut Vec<String>,
    host: &str,
    which: &str,
    o: &OriginConfig,
    backend_port: u16,
) {
    let cdn_on = o.cdn != "none";
    let cloudflare = o.cdn == "cloudflare";
    let hsts = !cdn_on;

    let proxy_location = |out: &mut Vec<String>, indent: &str| {
        out.push(format!("{indent}location / {{"));
        if o.cf_only && cloudflare {
            // 仅允许 Cloudflare 节点：白名单 + 拒绝直连
            for line in cf_allow_block() {
                out.push(line.replace("        ", &format!("{indent}    ")));
            }
        }
        out.push(format!("{indent}    proxy_pass http://127.0.0.1:{backend_port};"));
        out.push(format!("{indent}    proxy_http_version 1.1;"));
        out.push(format!("{indent}    proxy_set_header Connection \"\";"));
        for line in proxy_headers(&o.real_ip_header, cloudflare) {
            out.push(line.replace("    ", &format!("{indent}    ")));
        }
        out.push(format!("{indent}    proxy_read_timeout 60s;"));
        out.push(format!("{indent}}}"));
        // 静态资源长缓存（与托管约定一致）
        out.push(format!("{indent}location ~* \\.(css|js|svg|png|jpe?g|webp|woff2?)$ {{"));
        out.push(format!("{indent}    proxy_pass http://127.0.0.1:{backend_port};"));
        out.push(format!("{indent}    add_header Cache-Control \"public, max-age=604800\";"));
        out.push(format!("{indent}    expires 7d;"));
        out.push(format!("{indent}}}"));
    };

    let server = |out: &mut Vec<String>, port: u16, tls: Option<(String, String)>| {
        out.push(String::new());
        if let Some((cert, key)) = tls {
            out.push(format!("server {{"));
            out.push(format!("    listen {port} ssl;"));
            out.push(format!("    listen [::]:{port} ssl;"));
            out.push(format!("    server_name {host};"));
            out.push(format!("    ssl_certificate     {cert};"));
            out.push(format!("    ssl_certificate_key {key};"));
            out.push("    ssl_protocols TLSv1.2 TLSv1.3;".to_string());
            out.push("    ssl_prefer_server_ciphers off;".to_string());
        } else {
            out.push(format!("server {{"));
            out.push(format!("    listen {port};"));
            out.push(format!("    listen [::]:{port};"));
            out.push(format!("    server_name {host};"));
        }
        // 媒体上传上限（图片 ≤8MB + multipart 开销）——覆盖 install.sh 默认值
        out.push("    client_max_body_size 16m;".to_string());
        if cloudflare {
            for range in CF_V4 {
                out.push(format!("    set_real_ip_from {range};"));
            }
            for range in CF_V6 {
                out.push(format!("    set_real_ip_from {range};"));
            }
            out.push(format!("    real_ip_header {0};", o.real_ip_header));
        }
        for line in security_headers(hsts) {
            out.push(line);
        }
        proxy_location(out, "    ");
        out.push("}".to_string());
    };

    if !cdn_on {
        // HTTP → HTTPS 跳转（域名模式）
        out.push(String::new());
        out.push("server {".to_string());
        out.push("    listen 80;".to_string());
        out.push("    listen [::]:80;".to_string());
        out.push(format!("    server_name {host};"));
        out.push(format!("    location /.well-known/acme-challenge/ {{ root /var/www/certbot; }}"));
        out.push(format!("    location / {{ return 301 https://{host}$request_uri; }}"));
        out.push("}".to_string());
        // HTTPS（certbot 路径，与 install.sh 的 acme 模式一致）
        let (cert, key) = cert_paths(host, which, o.cdn.as_str());
        server(out, 443, Some((cert, key)));
        return;
    }

    match o.ssl_mode.as_str() {
        "flexible" => {
            // 明文回源 HTTP，不做跳转（避免循环）
            server(out, o.cf_http_port, None);
        }
        _ => {
            // Full / Strict：HTTPS 回源
            let (cert, key) = cert_paths(host, which, o.cdn.as_str());
            server(out, o.cf_https_port, Some((cert, key)));
            // 同时保留明文 HTTP 入口（CF 灵活回源兼容，或直连诊断用），301 → https
            out.push(String::new());
            out.push("server {".to_string());
            out.push(format!("    listen {};", o.cf_http_port));
            out.push(format!("    listen [::]:{};", o.cf_http_port));
            out.push(format!("    server_name {host};"));
            let port_suffix = if o.cf_https_port == 443 { String::new() } else { format!(":{}", o.cf_https_port) };
            out.push(format!("    location /.well-known/acme-challenge/ {{ root /var/www/certbot; }}"));
            out.push(format!("    location / {{ return 301 https://{host}{port_suffix}$request_uri; }}"));
            out.push("}".to_string());
        }
    }
}

/// 生成完整 Nginx 站点配置（/etc/nginx/sites-available/blog）。
pub fn build_nginx(s: &DomainSettings, backend_port: u16) -> String {
    let mut out = vec![
        "# 由博客管理面板生成 —— 不要手工编辑（下次「应用更改」会整体覆盖）".to_string(),
        format!("# 生成时间：{}", chrono_like_now()),
        String::new(),
    ];
    let user = OriginConfig {
        cdn: s.cdn.clone(),
        cdn_name: s.cdn_name.clone(),
        ssl_mode: s.ssl_mode.clone(),
        cf_http_port: s.cf_http_port,
        cf_https_port: s.cf_https_port,
        real_ip_header: s.real_ip_header.clone(),
        cf_only: s.cf_only,
    };
    render_endpoint(&mut out, &s.user_host, "user", &user, backend_port);

    if !s.admin_host.is_empty() {
        let admin = s.admin_origin.clone().unwrap_or_else(|| OriginConfig {
            cdn: s.cdn.clone(),
            cdn_name: s.cdn_name.clone(),
            ssl_mode: s.ssl_mode.clone(),
            cf_http_port: s.cf_http_port,
            cf_https_port: s.cf_https_port,
            real_ip_header: s.real_ip_header.clone(),
            cf_only: s.cf_only,
        });
        // 独立管理域名也需要自己的证书路径
        render_endpoint(&mut out, &s.admin_host, "admin", &admin, backend_port);
    }
    out.join("\n") + "\n"
}

fn chrono_like_now() -> String {
    // 避免引入 chrono：用 sec 精度时间戳即可
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix:{ts}")
}

/// 助手路径与暂存目录（可用环境变量覆盖，便于测试）。
pub fn helper_path() -> String {
    std::env::var("DOMAIN_HELPER").unwrap_or_else(|_| "/usr/local/bin/blog-domain-apply".into())
}

pub fn state_dir(cfg: &Config) -> std::path::PathBuf {
    if let Ok(v) = std::env::var("DOMAIN_DIR") {
        if !v.trim().is_empty() {
            return std::path::PathBuf::from(v);
        }
    }
    std::path::PathBuf::from(&cfg.upload_dir)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| std::path::PathBuf::from("/var/lib/blog"))
}

pub fn cert_stage_path(cfg: &Config, which: &str, ext: &str) -> std::path::PathBuf {
    state_dir(cfg).join(format!("cert-request-{which}.{ext}"))
}

pub fn result_path(cfg: &Config) -> std::path::PathBuf {
    state_dir(cfg).join("domain-result.json")
}

pub fn read_result(cfg: &Config) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(result_path(cfg)).ok()?;
    serde_json::from_str(&text).ok()
}

/// 「应用更改」请求体：settings + 可选的逐入口源证书（PEM）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CertPair {
    pub cert_pem: String,
    pub key_pem: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyDomainInput {
    pub settings: DomainSettings,
    #[serde(default)]
    pub certs: std::collections::HashMap<String, CertPair>,
}
