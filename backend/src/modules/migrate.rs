//! 管理端「数据迁移」：磁盘 ↔ Telegram 双向迁移（媒体），以及文章密文镜像补齐。
//!
//! 原则（与存储层一致）：
//! - 默认走磁盘；TG 需要管理员显式发起迁移。
//! - 每一步都「先写新 → 校验（sha256/decrypt 或 getFile）→ 翻转 storage 字段 → 删旧」，可断点续跑、幂等。
//! - 一次只允许一个任务在跑；进度写 migration_jobs 表，admin 轮询查看。
//! - TG 读取一律经 VPS 代理（getFile/下载），绝不把 TG 地址暴露给前端。

use crate::{
    crypto,
    error::AppError,
    settings,
    state::AppState,
    storage::{disk_file, cache_file, cache_dir, media_key, tg_download, tg_send_document, tg_api, append_journal},
};
use axum::{
    extract::State,
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
pub struct MigrateInput {
    /// media_to_tg | media_to_disk | posts_mirror
    pub kind: String,
}

/// GET /api/admin/storage/stats —— 存储概览（给迁移卡展示）
pub async fn storage_stats(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let (disk_media, tg_media, media_bytes): (i64, i64, i64) = sqlx::query_as(
        "SELECT
            COALESCE(SUM(CASE WHEN storage = 'disk' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN storage = 'telegram' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(size), 0)
         FROM media",
    )
    .fetch_one(&state.pool)
    .await?;
    let posts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts").fetch_one(&state.pool).await?;
    let posts_synced: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts WHERE tg_synced = 1").fetch_one(&state.pool).await?;
    let s = settings::load(&state.pool, &state.cfg).await?;

    // 缓存目录占用（TG 模式回源速度的生命线）
    let mut cache_bytes: u64 = 0;
    if let Ok(entries) = std::fs::read_dir(cache_dir(&state.cfg)) {
        for e in entries.flatten() {
            if let Ok(meta) = e.metadata() {
                if meta.is_file() {
                    cache_bytes += meta.len();
                }
            }
        }
    }

    Ok(Json(json!({
        "storage_mode": s.storage_mode,
        "tg_configured": !s.tg_bot_token.is_empty() && !s.tg_chat_id.is_empty(),
        "disk_media": disk_media,
        "tg_media": tg_media,
        "media_bytes": media_bytes,
        "posts": posts,
        "posts_synced": posts_synced,
        "cache_bytes": cache_bytes,
    })))
}

/// GET /api/admin/storage/jobs —— 最近 10 个迁移任务
pub async fn list_jobs(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(i64, String, String, String, i64, i64, i64, Option<String>, String, String)> = sqlx::query_as(
        "SELECT id, kind, direction, status, total, done, failed, last_error, created_at, updated_at
         FROM migration_jobs ORDER BY id DESC LIMIT 10",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(json!({
        "jobs": rows.into_iter().map(|(id, kind, direction, status, total, done, failed, last_error, created_at, updated_at)| json!({
            "id": id, "kind": kind, "direction": direction, "status": status,
            "total": total, "done": done, "failed": failed, "last_error": last_error,
            "created_at": created_at, "updated_at": updated_at,
        })).collect::<Vec<_>>(),
    })))
}

/// POST /api/admin/storage/migrate —— 发起迁移（一次一个）
pub async fn start_migrate(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
    Json(input): Json<MigrateInput>,
) -> Result<impl IntoResponse, AppError> {
    let kind = input.kind.trim().to_string();
    let (direction, total): (&str, i64) = match kind.as_str() {
        "media_to_tg" => {
            let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM media WHERE storage = 'disk'").fetch_one(&state.pool).await?;
            ("to_telegram", n)
        }
        "media_to_disk" => {
            let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM media WHERE storage = 'telegram'").fetch_one(&state.pool).await?;
            ("to_disk", n)
        }
        "posts_mirror" => {
            let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts WHERE tg_synced = 0").fetch_one(&state.pool).await?;
            ("to_telegram", n)
        }
        _ => return Err(AppError::BadRequest("未知迁移类型".into())),
    };
    let s = settings::load(&state.pool, &state.cfg).await?;
    if kind != "media_to_disk" && (s.tg_bot_token.is_empty() || s.tg_chat_id.is_empty()) {
        return Err(AppError::BadRequest("Telegram 未配置 Bot Token / Chat ID，无法迁移到 TG".into()));
    }

    // 一次只允许一个任务
    let running: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM migration_jobs WHERE status = 'running'").fetch_one(&state.pool).await?;
    if running > 0 {
        return Err(AppError::Conflict("已有迁移任务在运行，请等待其完成".into()));
    }

    let res = sqlx::query("INSERT INTO migration_jobs (kind, direction, total) VALUES (?, ?, ?)")
        .bind(&kind).bind(direction).bind(total)
        .execute(&state.pool).await?;
    let job_id = res.last_insert_rowid();

    let pool = state.pool.clone();
    let cfg = state.cfg.clone();
    let content_key = state.content_key;
    tokio::spawn(async move {
        let result = match kind.as_str() {
            "media_to_tg" => media_to_tg(&pool, &cfg, job_id).await,
            "media_to_disk" => media_to_disk(&pool, &cfg, &content_key, job_id).await,
            _ => posts_mirror(&pool, &cfg, job_id).await,
        };
        if let Err(e) = result {
            let _ = sqlx::query("UPDATE migration_jobs SET status = 'failed', last_error = ?, updated_at = datetime('now') WHERE id = ?")
                .bind(e.to_string()).bind(job_id).execute(&pool).await;
            append_journal(&cfg, &json!({"kind":"migration","job":job_id,"error":e.to_string()}));
        }
    });

    Ok(Json(json!({ "ok": true, "job_id": job_id, "total": total })))
}

async fn job_tick(pool: &sqlx::SqlitePool, job_id: i64, ok: bool, err: Option<String>) {
    if ok {
        let _ = sqlx::query("UPDATE migration_jobs SET done = done + 1, updated_at = datetime('now') WHERE id = ?")
            .bind(job_id).execute(pool).await;
    } else {
        let _ = sqlx::query("UPDATE migration_jobs SET failed = failed + 1, last_error = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(err.unwrap_or_else(|| "未知错误".into())).bind(job_id).execute(pool).await;
    }
}

async fn job_finish(pool: &sqlx::SqlitePool, job_id: i64) {
    let failed: i64 = sqlx::query_scalar("SELECT failed FROM migration_jobs WHERE id = ?")
        .bind(job_id).fetch_one(pool).await.unwrap_or(0);
    let status = if failed > 0 { "failed" } else { "done" };
    let _ = sqlx::query("UPDATE migration_jobs SET status = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(status).bind(job_id).execute(pool).await;
}

/// 媒体：磁盘 → TG（写 TG → getFile 校验 → 翻转 storage → 删磁盘文件）
async fn media_to_tg(pool: &sqlx::SqlitePool, cfg: &std::sync::Arc<crate::config::Config>, job_id: i64) -> Result<(), AppError> {
    let s = settings::load(pool, cfg).await?;
    let rows: Vec<(String,)> = sqlx::query_as("SELECT sha256 FROM media WHERE storage = 'disk' ORDER BY id").fetch_all(pool).await?;
    for (sha,) in rows {
        let path = disk_file(cfg, &sha);
        let cipher = match std::fs::read(&path) {
            Ok(b) => b,
            Err(_) => { job_tick(pool, job_id, false, Some(format!("磁盘文件缺失：{sha}"))).await; continue; }
        };
        // 先落缓存，TG 失败也不丢图
        std::fs::create_dir_all(cache_dir(cfg)).map_err(AppError::internal)?;
        let cache_path = cache_file(cfg, &sha);
        if let Err(e) = std::fs::write(&cache_path, &cipher) {
            job_tick(pool, job_id, false, Some(format!("写缓存失败：{e}"))).await; continue;
        }
        match tg_send_document(&s.tg_bot_token, &s.tg_chat_id, &format!("{sha}.bin"), cipher, &format!("blog-media:{sha}")).await {
            Ok((file_id, message_id)) => {
                // getFile 校验可下载
                let verify = tg_api(&s.tg_bot_token, "getFile", None, Some(vec![("file_id", file_id.clone())])).await;
                if verify.is_err() {
                    let _ = std::fs::remove_file(&cache_path);
                    job_tick(pool, job_id, false, Some("getFile 校验失败".into())).await; continue;
                }
                sqlx::query("UPDATE media SET storage = 'telegram', ref = ? WHERE sha256 = ? AND storage = 'disk'")
                    .bind(format!("{file_id}:{message_id}")).bind(&sha).execute(pool).await?;
                let _ = std::fs::remove_file(&path);
                append_journal(cfg, &json!({"kind":"migration","dir":"media_to_tg","sha256":sha,"file_id":file_id,"message_id":message_id}));
                job_tick(pool, job_id, true, None).await;
            }
            Err(e) => {
                let _ = std::fs::remove_file(&cache_path);
                job_tick(pool, job_id, false, Some(e.to_string())).await;
            }
        }
    }
    job_finish(pool, job_id).await;
    Ok(())
}

/// 媒体：TG → 磁盘（getFile/缓存取回 → 解密 sha256 校验 → 写磁盘 → 翻转 storage → 删 TG 消息，尽力）
async fn media_to_disk(pool: &sqlx::SqlitePool, cfg: &std::sync::Arc<crate::config::Config>, content_key: &[u8; crypto::KEY_LEN], job_id: i64) -> Result<(), AppError> {
    let s = settings::load(pool, cfg).await?;
    let key = media_key(content_key);
    let rows: Vec<(String, String, String)> = sqlx::query_as("SELECT sha256, ref, content_type FROM media WHERE storage = 'telegram' ORDER BY id").fetch_all(pool).await?;
    for (sha, reference, _content_type) in rows {
        let cipher = match std::fs::read(cache_file(cfg, &sha)) {
            Ok(b) => Some(b),
            Err(_) => {
                let file_id = reference.split(':').next().unwrap_or("").to_string();
                if file_id.is_empty() || s.tg_bot_token.is_empty() {
                    None
                } else {
                    match tg_download(&s.tg_bot_token, &file_id).await {
                        Ok(b) => Some(b),
                        Err(e) => { job_tick(pool, job_id, false, Some(e.to_string())).await; None }
                    }
                }
            }
        };
        let Some(cipher) = cipher else { continue };

        // 端到端校验：解密 → sha256(明文) 必须等于行主键
        let verified = crypto::decrypt(&key, &cipher)
            .map(|plain| crypto::sha256_hex(&plain) == sha)
            .unwrap_or(false);
        if !verified {
            job_tick(pool, job_id, false, Some(format!("校验失败（sha256/解密不匹配）：{sha}"))).await; continue;
        }
        // 原子写磁盘
        let tmp = disk_file(cfg, &format!("{sha}.tmp-{}", std::process::id()));
        if let Err(e) = std::fs::write(&tmp, &cipher).and_then(|_| std::fs::rename(&tmp, disk_file(cfg, &sha))) {
            let _ = std::fs::remove_file(&tmp);
            job_tick(pool, job_id, false, Some(format!("写磁盘失败：{e}"))).await; continue;
        }
        sqlx::query("UPDATE media SET storage = 'disk', ref = ? WHERE sha256 = ? AND storage = 'telegram'")
            .bind(format!("{sha}.bin")).bind(&sha).execute(pool).await?;
        let _ = std::fs::remove_file(cache_file(cfg, &sha));
        // 尽力删 TG 消息（真正的「搬走」）；失败只记日志不阻塞
        if let Some(msg_id) = reference.split(':').nth(1).and_then(|v| v.parse::<i64>().ok()) {
            if msg_id > 0 && !s.tg_bot_token.is_empty() {
                let _ = tg_api(&s.tg_bot_token, "deleteMessage", None, Some(vec![("chat_id", s.tg_chat_id.clone()), ("message_id", msg_id.to_string())])).await;
            }
        }
        append_journal(cfg, &json!({"kind":"migration","dir":"media_to_disk","sha256":sha}));
        job_tick(pool, job_id, true, None).await;
    }
    job_finish(pool, job_id).await;
    Ok(())
}

/// 文章密文镜像补齐：tg_synced = 0 → 重新 sendDocument，成功置 1
async fn posts_mirror(pool: &sqlx::SqlitePool, cfg: &std::sync::Arc<crate::config::Config>, job_id: i64) -> Result<(), AppError> {
    let s = settings::load(pool, cfg).await?;
    let rows: Vec<(i64, String, String, Vec<u8>)> = sqlx::query_as(
        "SELECT id, slug, COALESCE(updated_at, created_at), content_cipher FROM posts WHERE tg_synced = 0",
    ).fetch_all(pool).await?;
    for (id, slug, updated_at, cipher) in rows {
        match tg_send_document(&s.tg_bot_token, &s.tg_chat_id, &format!("post-{slug}.enc"), cipher, &format!("blog-post:{slug}:{updated_at}")).await {
            Ok((file_id, message_id)) => {
                sqlx::query("UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?")
                    .bind(&file_id).bind(message_id).bind(id).execute(pool).await?;
                append_journal(cfg, &json!({"kind":"migration","dir":"posts_mirror","slug":slug,"file_id":file_id,"message_id":message_id}));
                job_tick(pool, job_id, true, None).await;
            }
            Err(e) => job_tick(pool, job_id, false, Some(e.to_string())).await,
        }
    }
    job_finish(pool, job_id).await;
    Ok(())
}
