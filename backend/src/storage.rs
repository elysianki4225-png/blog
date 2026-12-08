//! 媒体与内容的 Telegram/磁盘双后端加密存储。
//!
//! 数据布局：
//! - 磁盘模式：密文 .bin 存 <upload_dir>/<sha256>.bin（0600）
//! - Telegram 模式：密文先落入 <upload_dir>/cache/<sha256>.bin，再 sendDocument 发到 TG；
//!   读取时优先本地缓存，缓存缺失才 getFile 回源（单机博客量级，天然够快）
//! - 两种模式对外都是 /api/media/<sha256>.<ext>，切换存储模式不影响已有文章
//!
//! 正文（markdown）同样加密后存 SQLite BLOB（content_cipher），并异步镜像一份密文到 TG
//! （sendDocument），file_id 记在 posts.tg_file_id；恢复索引见 /var/lib/blog/vault.jsonl。

use crate::{config::Config, crypto, error::AppError, settings};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::path::PathBuf;

pub struct MediaStore {
    pub pool: SqlitePool,
    pub cfg: std::sync::Arc<Config>,
    pub master_key: [u8; crypto::KEY_LEN],
}

#[derive(Debug, Serialize)]
pub struct StoredMedia {
    pub sha256: String,
    pub url: String,
    pub content_type: String,
    pub size: usize,
}

fn ext_of(content_type: &str) -> Option<&'static str> {
    match content_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        "video/mp4" => Some("mp4"),
        "video/webm" => Some("webm"),
        _ => None,
    }
}

/// 媒体类型分档：图片 ≤ 8MB；视频 ≤ 19MB（为 20MB 的 TG getFile 上限留余量）
fn media_limit(content_type: &str) -> (&'static str, u64) {
    if content_type.starts_with("video/") {
        ("视频", 19 * 1024 * 1024)
    } else {
        ("图片", 8 * 1024 * 1024)
    }
}

pub fn media_key(master: &[u8; crypto::KEY_LEN]) -> [u8; crypto::KEY_LEN] {
    crypto::derive_key(master, b"blog-media-v1")
}

pub fn post_key(master: &[u8; crypto::KEY_LEN]) -> [u8; crypto::KEY_LEN] {
    crypto::derive_key(master, b"blog-post-v1")
}

/// TG Bot API：getFile 回源下载上限 20MB（超过即使上传成功也无法读取）。
/// 媒体迁移的「可迁移」门槛按这个执行；sendDocument 上传上限 50MB，这里不用。
pub const TG_DOWNLOAD_MAX: i64 = 20 * 1024 * 1024;
/// 单篇正文镜像上传上限（sendDocument）。
pub const TG_UPLOAD_MAX: i64 = 50 * 1024 * 1024;

pub(crate) fn upload_root(cfg: &Config) -> PathBuf { PathBuf::from(&cfg.upload_dir) }
pub(crate) fn cache_dir(cfg: &Config) -> PathBuf { PathBuf::from(&cfg.upload_dir).join("cache") }
pub(crate) fn cache_file(cfg: &Config, sha: &str) -> PathBuf { cache_dir(cfg).join(format!("{sha}.bin")) }
pub(crate) fn disk_file(cfg: &Config, sha: &str) -> PathBuf { upload_root(cfg).join(format!("{sha}.bin")) }

/// TG 缓存上限（LRU，按 mtime 最旧先删）。
/// 未设置 BLOG_CACHE_MAX_MB 时**自动检测磁盘总量**，取 5%（16MB–1GB）；
/// 检测失败兜底 256MB。显式设置 BLOG_CACHE_MAX_MB 时按设置值（16–4096 MB）。
/// 不绑定任何固定磁盘容量（如 5G）。
pub(crate) fn cache_cap_bytes(cfg: &Config) -> u64 {
    if let Some(mb) = std::env::var("BLOG_CACHE_MAX_MB")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        return mb.clamp(16, 4096) * 1024 * 1024;
    }
    match disk_space(upload_root(cfg).as_path()) {
        Some((total, _)) => (total / 20).clamp(16 * 1024 * 1024, 1024 * 1024 * 1024),
        None => 256 * 1024 * 1024, // 无法检测时的兜底值
    }
}

/// 把缓存目录裁剪到上限以内（按 mtime 从旧到新删除）。
pub fn evict_cache_to_cap(cfg: &Config) {
    let cap = cache_cap_bytes(cfg);
    let dir = cache_dir(cfg);
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if !path.is_file() {
                return None;
            }
            let md = e.metadata().ok()?;
            Some((path, md.len(), md.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH)))
        })
        .collect();
    let total: u64 = files.iter().map(|f| f.1).sum();
    if total <= cap {
        return;
    }
    files.sort_by_key(|f| f.2);
    let mut remaining = total;
    for (path, size, _) in files {
        if remaining <= cap {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            remaining -= size;
        }
    }
}

/// 写缓存并立即裁剪到上限（TG 模式下缓存无限增长会撑爆小盘）。
pub(crate) fn write_cache(cfg: &Config, sha: &str, cipher: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(cache_dir(cfg))?;
    std::fs::write(cache_file(cfg, sha), cipher)?;
    evict_cache_to_cap(cfg);
    Ok(())
}

/// 文件系统空间检测（Linux df -B1，返回 总字节数, 可用字节数）。
/// 返回 None 表示当前环境无法检测（非 GNU df / 探测失败），调用方必须显式处理，
/// 不允许把「检测不到」当成「空间充足」。
pub(crate) fn disk_space(path: &std::path::Path) -> Option<(u64, u64)> {
    let out = std::process::Command::new("df").arg("-B1").arg(path).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    // 文件系统名过长时 df 会换行，数字所在的是最后一行：
    // Filesystem 1B-blocks Used Available Use% Mounted on
    let line = text.lines().last()?;
    let cols: Vec<&str> = line.split_whitespace().collect();
    let total: u64 = cols.get(1)?.parse().ok()?;
    let available: u64 = cols.get(3)?.parse().ok()?;
    Some((total, available))
}

/// 文件系统可用字节数；无法检测返回 None。
pub(crate) fn disk_free_bytes(path: &std::path::Path) -> Option<u64> {
    disk_space(path).map(|(_, free)| free)
}

/// LRU：读命中时刷新缓存文件 mtime（set_modified 失败可忽略）。
fn touch_cache(cfg: &Config, sha: &str) {
    if let Ok(f) = std::fs::File::options().write(true).open(cache_file(cfg, sha)) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

/// vault.jsonl 单代大小上限（字节）：超过就轮转为 vault.jsonl.1（覆盖旧的 .1）。
/// 默认 10MB，可用 BLOG_VAULT_MAX_MB 覆盖（1–100）。防止日志写爆小盘。
fn vault_max_bytes() -> u64 {
    std::env::var("BLOG_VAULT_MAX_MB")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|mb| mb.clamp(1, 100) * 1024 * 1024)
        .unwrap_or(10 * 1024 * 1024)
}

pub fn append_journal(cfg: &Config, line: &Value) {
    let path = upload_root(cfg)
        .parent()
        .map(|p| p.join("vault.jsonl"))
        .unwrap_or_else(|| PathBuf::from("vault.jsonl"));
    // 日志轮转：超过上限就把当前文件改名为 .1（旧的 .1 丢弃），从空文件继续
    if let Ok(md) = std::fs::metadata(&path) {
        if md.len() > vault_max_bytes() {
            let rotated = path.with_extension("jsonl.1");
            let _ = std::fs::rename(&path, rotated);
        }
    }
    let entry = format!("{line}\n");
    use std::io::Write;
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(entry.as_bytes()));
}

pub(crate) async fn tg_api(token: &str, method: &str, form: Option<reqwest::multipart::Form>, params: Option<Vec<(&str, String)>>) -> Result<Value, AppError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(AppError::internal)?;
    let url = format!("https://api.telegram.org/bot{token}/{method}");
    let resp = if let Some(form) = form {
        client.post(&url).multipart(form).send().await
    } else {
        let body: serde_json::Map<String, Value> = params
            .unwrap_or_default()
            .into_iter()
            .map(|(k, v)| (k.to_string(), Value::String(v)))
            .collect();
        client.post(&url).json(&body).send().await
    };
    let resp = resp.map_err(|e| AppError::internal(format!("telegram api {method}: {e}")))?;
    let status = resp.status();
    let body: Value = resp.json().await.map_err(|e| AppError::internal(format!("telegram api {method} json: {e}")))?;
    if !status.is_success() || body.get("ok") != Some(&Value::Bool(true)) {
        let desc = body.get("description").and_then(Value::as_str).unwrap_or("unknown error");
        let retry = body.get("parameters").and_then(|p| p.get("retry_after")).and_then(Value::as_u64);
        return Err(AppError::BadRequest(format!("Telegram 错误：{desc}{}", retry.map(|s| format!("（{s}s 后重试）")).unwrap_or_default())));
    }
    Ok(body["result"].clone())
}

/// getChat/getMe 探测（设置页「测试连接」用，只读，不发消息）。
pub async fn tg_probe(token: &str, chat_id: &str) -> Result<(String, String), AppError> {
    let me = tg_api(token, "getMe", None, Some(vec![])).await?;
    let username = me.get("username").and_then(Value::as_str).unwrap_or("").to_string();
    let chat = tg_api(token, "getChat", None, Some(vec![("chat_id", chat_id.to_string())])).await?;
    let title = chat
        .get("title").or_else(|| chat.get("username")).or_else(|| chat.get("first_name"))
        .and_then(Value::as_str)
        .unwrap_or(chat_id)
        .to_string();
    Ok((username, title))
}

/// sendDocument 上传密文到 TG；返回 (file_id, message_id)。
pub(crate) async fn tg_send_document(token: &str, chat_id: &str, filename: &str, bytes: Vec<u8>, caption: &str) -> Result<(String, i64), AppError> {
    let part = reqwest::multipart::Part::bytes(bytes).file_name(filename.to_string());
    let form = reqwest::multipart::Form::new()
        .text("chat_id", chat_id.to_string())
        .text("caption", caption.to_string())
        .part("document", part);
    let result = tg_api(token, "sendDocument", Some(form), None).await?;
    let doc = result.get("document").ok_or_else(|| AppError::internal("telegram sendDocument 响应缺少 document"))?;
    let file_id = doc.get("file_id").and_then(Value::as_str).ok_or_else(|| AppError::internal("telegram 响应缺少 file_id"))?.to_string();
    let message_id = result.get("message_id").and_then(Value::as_i64).unwrap_or(0);
    Ok((file_id, message_id))
}

/// getFile 回源下载（file_id → 密文 bytes）。
pub(crate) async fn tg_download(token: &str, file_id: &str) -> Result<Vec<u8>, AppError> {
    let file = tg_api(token, "getFile", None, Some(vec![("file_id", file_id.to_string())])).await?;
    let file_path = file.get("file_path").and_then(Value::as_str).ok_or_else(|| AppError::internal("telegram getFile 响应缺少 file_path"))?;
    let url = format!("https://api.telegram.org/file/bot{token}/{file_path}");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(AppError::internal)?;
    let bytes = client.get(&url).send().await
        .map_err(|e| AppError::internal(format!("telegram 下载失败：{e}")))?
        .bytes().await
        .map_err(|e| AppError::internal(format!("telegram 下载失败：{e}")))?;
    Ok(bytes.to_vec())
}

impl MediaStore {
    fn media_key(&self) -> [u8; crypto::KEY_LEN] { media_key(&self.master_key) }

    async fn storage_mode(&self) -> Result<settings::SiteSettings, AppError> {
        settings::load(&self.pool, &self.cfg).await
    }

    /// 存储一张图片（已校验 content-type、大小）。
    pub async fn store(&self, bytes: &[u8], content_type: &str) -> Result<StoredMedia, AppError> {
        let ext = ext_of(content_type).ok_or_else(|| AppError::BadRequest("仅支持 PNG / JPEG / GIF / WebP / AVIF 图片与 MP4 / WebM 视频".into()))?;
        let (kind_label, limit) = media_limit(content_type);
        if bytes.len() as u64 > limit {
            return Err(AppError::BadRequest(format!("单个{kind_label}不能超过 {}MB", limit / 1024 / 1024)));
        }
        let sha = crypto::sha256_hex(bytes);

        // 幂等：同 sha 已存在则直接复用
        let existing: Option<(String, String)> =
            sqlx::query_as("SELECT sha256, content_type FROM media WHERE sha256 = ?")
                .bind(&sha)
                .fetch_optional(&self.pool)
                .await?;
        if existing.is_some() {
            return Ok(StoredMedia { sha256: sha.clone(), url: format!("/api/media/{sha}.{ext}"), content_type: content_type.to_string(), size: bytes.len() });
        }

        let key = self.media_key();
        let cipher = crypto::encrypt(&key, bytes)?;
        let s = self.storage_mode().await?;

        std::fs::create_dir_all(upload_root(&self.cfg)).ok();
        std::fs::create_dir_all(cache_dir(&self.cfg)).ok();

        let (storage, reference) = match s.storage_mode.as_str() {
            "telegram" => {
                if s.tg_bot_token.is_empty() || s.tg_chat_id.is_empty() {
                    return Err(AppError::BadRequest("Telegram 存储未配置 Bot Token / Chat ID".into()));
                }
                // 先写本地缓存（加密），TG 失败不丢图；写完裁剪到缓存上限
                write_cache(&self.cfg, &sha, &cipher).map_err(AppError::internal)?;
                match tg_send_document(&s.tg_bot_token, &s.tg_chat_id, &format!("{sha}.bin"), cipher.clone(), &format!("blog-media:{sha}")).await {
                    Ok((file_id, message_id)) => {
                        append_journal(&self.cfg, &json!({"kind":"media","sha256":sha,"file_id":file_id,"message_id":message_id,"ts":unix_now()}));
                        ("telegram".to_string(), format!("{file_id}:{message_id}"))
                    }
                    Err(e) => {
                        let _ = std::fs::remove_file(cache_file(&self.cfg, &sha));
                        return Err(e);
                    }
                }
            }
            _ => {
                std::fs::write(disk_file(&self.cfg, &sha), &cipher).map_err(AppError::internal)?;
                ("disk".to_string(), format!("{sha}.bin"))
            }
        };

        sqlx::query("INSERT INTO media (sha256, content_type, size, storage, ref) VALUES (?, ?, ?, ?, ?)")
            .bind(&sha)
            .bind(content_type)
            .bind(bytes.len() as i64)
            .bind(&storage)
            .bind(&reference)
            .execute(&self.pool)
            .await?;

        Ok(StoredMedia { sha256: sha.clone(), url: format!("/api/media/{sha}.{ext}"), content_type: content_type.to_string(), size: bytes.len() })
    }

    /// 读取并解密一张图片；返回 (明文, content_type)。
    pub async fn fetch(&self, sha256: &str) -> Result<(Vec<u8>, String), AppError> {
        if sha256.len() != 64 || !sha256.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(AppError::NotFound);
        }
        let row: Option<(String, String)> = sqlx::query_as("SELECT storage, ref FROM media WHERE sha256 = ?")
            .bind(sha256)
            .fetch_optional(&self.pool)
            .await?;
        let (storage, reference) = row.ok_or(AppError::NotFound)?;

        let cipher = match storage.as_str() {
            "disk" => std::fs::read(disk_file(&self.cfg, sha256))
                .map_err(|_| AppError::Gone)?,
            _ => {
                // telegram：先本地缓存，miss 再 getFile 回源并回填
                if let Ok(bytes) = std::fs::read(cache_file(&self.cfg, sha256)) {
                    touch_cache(&self.cfg, sha256);
                    bytes
                } else {
                    let s = self.storage_mode().await?;
                    let file_id = reference.split(':').next().unwrap_or("").to_string();
                    if s.tg_bot_token.is_empty() || file_id.is_empty() {
                        return Err(AppError::Gone);
                    }
                    let bytes = tg_download(&s.tg_bot_token, &file_id).await?;
                    let _ = write_cache(&self.cfg, sha256, &bytes);
                    bytes
                }
            }
        };

        let key = self.media_key();
        let plain = crypto::decrypt(&key, &cipher)?;
        let content_type: String = sqlx::query_scalar("SELECT content_type FROM media WHERE sha256 = ?")
            .bind(sha256)
            .fetch_one(&self.pool)
            .await?;
        Ok((plain, content_type))
    }
}

/// 发布/更新文章时，把密文异步镜像到 TG（best-effort，绝不阻塞保存）。
pub async fn mirror_post_to_telegram(
    pool: SqlitePool,
    cfg: std::sync::Arc<Config>,
    post_id: i64,
    slug: String,
    updated_at: String,
    cipher: Vec<u8>,
) {
    let send = async {
        let s = settings::load(&pool, &cfg).await?;
        if s.tg_bot_token.is_empty() || s.tg_chat_id.is_empty() {
            return Ok::<Option<(String, i64)>, AppError>(None);
        }
        let mut last_err: Option<AppError> = None;
        for delay_secs in [0u64, 2, 6] {
            if delay_secs > 0 {
                tokio::time::sleep(std::time::Duration::from_secs(delay_secs)).await;
            }
            match tg_send_document(&s.tg_bot_token, &s.tg_chat_id, &format!("post-{slug}.enc"), cipher.clone(), &format!("blog-post:{slug}:{updated_at}")).await {
                Ok(ids) => return Ok(Some(ids)),
                Err(e) => last_err = Some(e),
            }
        }
        Err(last_err.unwrap_or_else(|| AppError::internal("telegram mirror failed")))
    };

    match send.await {
        Ok(Some((file_id, message_id))) => {
            let _ = sqlx::query("UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?")
                .bind(&file_id).bind(message_id).bind(post_id)
                .execute(&pool).await;
            append_journal(&cfg, &json!({"kind":"post","slug":slug,"file_id":file_id,"message_id":message_id,"updated_at":updated_at,"ts":unix_now()}));
        }
        Ok(None) => {
            let _ = sqlx::query("UPDATE posts SET tg_synced = 0 WHERE id = ?").bind(post_id).execute(&pool).await;
        }
        Err(e) => {
            let _ = sqlx::query("UPDATE posts SET tg_synced = 0 WHERE id = ?").bind(post_id).execute(&pool).await;
            append_journal(&cfg, &json!({"kind":"post","slug":slug,"error":e.to_string(),"updated_at":updated_at,"ts":unix_now()}));
            tracing::warn!("文章 {slug} 镜像到 Telegram 失败：{e}");
        }
    }
}

/// 删除文章时同步删除 TG 里的密文（best-effort；调用方需在删行前取好 message_id）。
pub async fn delete_post_from_telegram(
    pool: SqlitePool,
    cfg: std::sync::Arc<Config>,
    message_id: Option<i64>,
) {
    let Some(message_id) = message_id else { return };
    if message_id <= 0 { return; }
    let Ok(s) = settings::load(&pool, &cfg).await else { return };
    if s.tg_bot_token.is_empty() || s.tg_chat_id.is_empty() { return }
    let _ = tg_api(&s.tg_bot_token, "deleteMessage", None, Some(vec![("chat_id", s.tg_chat_id.clone()), ("message_id", message_id.to_string())])).await;
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
