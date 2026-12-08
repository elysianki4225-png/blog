//! Telegram 访问代理（管理员面板可配）。
//!
//! - 存储在 meta 键 `tg_proxy`（JSON）：`{ mode: "none"|"socks5"|"http"|"xray", url?, xray? }`
//! - 作用于**所有**后端发往 Telegram 的请求（sendDocument / getFile / getMe / deleteMessage …）
//! - 用户显式配置了代理但代理不可用时，TG 请求**直接失败**（不静默回落直连 —— 那会违背配置意图）
//! - mode = none/缺失/坏 JSON：坏 JSON 视为未配置（宽松），但显式 URL 校验失败会在 PUT 时报错
//!
//! 部署脚本探测到的环境（BLOG_TG_NETWORK / BLOG_TG_DIRECT）只用于 UI 提示，不影响行为。

use crate::{db::get_meta, error::AppError};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct XrayInfo {
    /// 上游节点主机（仅展示/日志用途）
    pub upstream_host: String,
    /// 本地回环入站端口
    pub port: u16,
    pub version: String,
    pub installed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TgProxy {
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xray: Option<XrayInfo>,
}

impl TgProxy {
    pub fn direct() -> Self {
        Self { mode: "none".into(), url: None, xray: None }
    }
}

/// 读取当前代理配置；meta 缺失/坏 JSON → 直连（宽松，避免坏配置拖垮站点）。
pub async fn load(pool: &SqlitePool) -> Result<TgProxy, AppError> {
    match get_meta(pool, "tg_proxy").await? {
        None => Ok(TgProxy::direct()),
        Some(raw) => match serde_json::from_str::<TgProxy>(&raw) {
            Ok(p) => Ok(p),
            Err(_) => Ok(TgProxy::direct()),
        },
    }
}

/// 写入代理配置（调用方需先校验 URL）。
pub async fn save(pool: &SqlitePool, proxy: &TgProxy) -> Result<(), AppError> {
    let raw = serde_json::to_string(proxy).map_err(AppError::internal)?;
    sqlx::query("INSERT INTO meta (key, value) VALUES ('tg_proxy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(raw)
        .execute(pool)
        .await?;
    Ok(())
}

/// 校验用户输入的代理 URL；返回规范化字符串。
/// - socks5/socks5h → 要求端口；http/https → 要求端口
/// - 允许 user:pass@（可选）
pub fn validate_proxy_url(mode: &str, raw: &str) -> Result<String, AppError> {
    let v = raw.trim().to_string();
    if v.is_empty() {
        return Err(AppError::BadRequest("代理地址不能为空".into()));
    }
    if v.chars().count() > 300 {
        return Err(AppError::BadRequest("代理地址过长（最多 300 字符）".into()));
    }
    let url = reqwest::Url::parse(&v).map_err(|_| AppError::BadRequest("代理地址无法解析（示例：socks5://127.0.0.1:1080 或 http://user:pass@127.0.0.1:8080）".into()))?;
    let host_ok = url.host_str().map(|h| !h.is_empty()).unwrap_or(false);
    if !host_ok {
        return Err(AppError::BadRequest("代理地址缺少主机名".into()));
    }
    match mode {
        "socks5" => {
            if !matches!(url.scheme(), "socks5" | "socks5h") {
                return Err(AppError::BadRequest("SOCKS 模式只支持 socks5:// 或 socks5h://".into()));
            }
        }
        "http" => {
            if !matches!(url.scheme(), "http" | "https") {
                return Err(AppError::BadRequest("HTTP 模式只支持 http:// 或 https://".into()));
            }
        }
        _ => return Err(AppError::BadRequest("未知代理模式（socks5 | http | none）".into())),
    }
    if url.port().is_none() {
        return Err(AppError::BadRequest("代理地址需要显式端口号（例如 socks5://127.0.0.1:1080）".into()));
    }
    Ok(v)
}

/// 由 meta 配置构建 reqwest 代理；mode=none → Ok(None)。解析失败（理论上不会：PUT 已校验）→ Err。
pub async fn build_proxy(pool: &SqlitePool) -> Result<Option<reqwest::Proxy>, AppError> {
    let p = load(pool).await?;
    match p.mode.as_str() {
        "none" | "" => Ok(None),
        "socks5" | "http" | "xray" => {
            let url = p.url.clone().unwrap_or_default();
            if url.is_empty() {
                return Ok(None); // 兼容：只有 xray 卸载残留的空壳
            }
            let label = match p.mode.as_str() {
                "socks5" => "SOCKS5",
                "http" => "HTTP",
                _ => "Xray（本地 SOCKS）",
            };
            let proxy = reqwest::Proxy::all(url.as_str())
                .map_err(|e| AppError::internal(format!("{label} 代理地址无效（{e}），请到「设置 → Telegram 代理」修正")))?;
            Ok(Some(proxy))
        }
        _ => Ok(None),
    }
}

/// 构造走（可选）代理的 TG HTTP 客户端。
pub async fn tg_client(pool: &SqlitePool, timeout_secs: u64) -> Result<reqwest::Client, AppError> {
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs));
    if let Some(proxy) = build_proxy(pool).await? {
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(AppError::internal)
}

/// 测试「直连 TG」是否可达（不走代理；3~5s 超时）。任何 HTTP 响应都算直连可用。
pub async fn probe_direct() -> bool {
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    client.get("https://api.telegram.org/").send().await.is_ok()
}

/// 测试「当前代理」是否可达 TG；mode=none 时返回 None（未配置）。
pub async fn probe_via_proxy(pool: &SqlitePool) -> Result<Option<bool>, AppError> {
    let p = load(pool).await?;
    if p.mode == "none" || p.url.as_deref().unwrap_or("").is_empty() {
        return Ok(None);
    }
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(6));
    if let Some(proxy) = build_proxy(pool).await? {
        builder = builder.proxy(proxy);
    }
    let client = builder.build().map_err(AppError::internal)?;
    Ok(Some(client.get("https://api.telegram.org/").send().await.is_ok()))
}
