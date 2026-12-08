//! 管理端「数据迁移」：磁盘 ↔ Telegram 双向迁移（媒体），以及文章密文镜像补齐。
//!
//! 原则（与存储层一致）：
//! - 默认走磁盘；TG 需要管理员显式发起迁移。
//! - 每一步都「先写新 → 校验（sha256/decrypt 或 getFile）→ 翻转 storage 字段 → 删旧」，可断点续跑、幂等。
//! - 一次只允许一个任务在跑；进度写 migration_jobs 表，admin 轮询查看。
//! - TG 读取一律经 VPS 代理（getFile/下载），绝不把 TG 地址暴露给前端。
//!
//! 小容量磁盘 / 上万篇文章的设计（磁盘容量一律自动检测，不绑定任何固定值）：
//! - 迁移前强制预检（POST /api/admin/storage/preflight 与启动时的服务端硬校验）：
//!   媒体→磁盘 需满足 可用空间 ≥ 待迁字节 + 512MB 余量；TG 不接受的文件（Bot API
//!   getFile 上限 20MB）在预检与迁移时都会标为 skipped，不会计入失败、也不会反复重试。
//! - 媒体→TG 迁移成功后立刻删掉本地缓存（文件已上 TG，留缓存只会占盘）；
//!   读回源会按需重建，缓存有全局 LRU 上限（自动 = 探测到的磁盘总量/20，16MB–1GB；BLOG_CACHE_MAX_MB 可强制指定）。
//! - FTS5 全文索引常驻 SQLite，与正文存哪无关，上万篇仍是毫秒级。
//! - 任务在后端 tokio 中运行，与前端是否断开无关；退出界面不中断；重新打开可看到进度。
//! - 进程重启时，启动自检会把残留的 running 任务标记为 failed（可重新发起，已完成项不会重复迁移）。
//! - 支持取消：POST /api/admin/storage/jobs/{id}/cancel；任务在下一个文件边界停止。

use crate::{
    crypto,
    error::AppError,
    settings,
    state::AppState,
    storage::{disk_file, cache_file, cache_dir, disk_free_bytes, disk_space, media_key, upload_root, tg_download, tg_send_document, tg_api, append_journal, evict_cache_to_cap, TG_DOWNLOAD_MAX, TG_UPLOAD_MAX},
};
use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

/// 迁移到磁盘时要求的安全余量（在待迁字节之上额外保留）。
const DISK_RESERVE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Deserialize)]
pub struct MigrateInput {
    /// media_to_tg | media_to_disk | posts_mirror
    pub kind: String,
}

#[derive(Deserialize)]
pub struct PreflightInput {
    /// media_to_tg | media_to_disk | posts_mirror
    pub kind: String,
}

/// 该方向「不迁移」的静态说明（预检响应与文档共用）。
fn exclusion_notes(kind: &str) -> Vec<&'static str> {
    match kind {
        "media_to_tg" => vec![
            "单文件 > 20MB（TG Bot API getFile 回源上限，迁过去也读不出来）——保留在磁盘并跳过",
            "vault.jsonl 操作日志、磁盘上的 SQLite 数据库、posts_fts 全文索引、secret.key 主密钥 —— 本就不迁移",
            "文章正文密文（content_cipher）不在本任务搬运；TG 里的文章镜像只是副本",
            "likes / 分类 / 标签 / sessions —— 结构性数据不纳入迁移",
            "迁移期间产生的缓存会在迁移后清理并受 LRU 上限约束",
        ],
        "media_to_disk" => vec![
            "单文件 > 20MB（TG Bot API getFile 上限，无法回源）——跳过，只能留在 TG 或手动删",
            "TG 里的文章密文镜像消息不会回搬；本任务只搬媒体文件",
            "没有 TG 凭据时只能迁移本地缓存命中的项，其余会失败",
            "vault.jsonl 日志、数据库、secret.key —— 本就不迁移",
        ],
        _ => vec![
            "本任务只向上补齐文章密文副本，不会搬走本地 content_cipher（本地始终是主库）",
            "单篇正文 > 50MB（TG Bot API sendDocument 上限）——跳过",
            "TG 中孤儿镜像消息（本地文章已删但 TG 还在）不会被本任务清理",
            "媒体文件不在本任务范围，见上面两个媒体迁移",
        ],
    }
}

struct Candidate {
    id: String,          // sha256（媒体）或 post id 字符串（文章）
    label: String,       // 展示用短标识
    bytes: i64,
    migratable: bool,
    skip_reason: &'static str,
}

/// 汇总候选项（不落地任何改动）。
async fn gather_candidates(pool: &sqlx::SqlitePool, kind: &str) -> Result<Vec<Candidate>, AppError> {
    match kind {
        "media_to_tg" | "media_to_disk" => {
            let storage = if kind == "media_to_tg" { "disk" } else { "telegram" };
            let rows: Vec<(String, i64)> = sqlx::query_as("SELECT sha256, size FROM media WHERE storage = ? ORDER BY id")
                .bind(storage)
                .fetch_all(pool)
                .await?;
            Ok(rows.into_iter().map(|(sha, size)| Candidate {
                label: format!("{}…", &sha[..8.min(sha.len())]),
                id: sha,
                bytes: size,
                migratable: size <= TG_DOWNLOAD_MAX,
                skip_reason: "超过 TG Bot API 回源上限（20MB），迁移后无法读取",
            }).collect())
        }
        "posts_mirror" => {
            let rows: Vec<(i64, String, i64)> = sqlx::query_as(
                "SELECT id, slug, COALESCE(LENGTH(content_cipher), 0) FROM posts WHERE tg_synced = 0 ORDER BY id",
            ).fetch_all(pool).await?;
            Ok(rows.into_iter().map(|(id, slug, size)| Candidate {
                label: format!("#{} {}", id, slug.chars().take(32).collect::<String>()),
                id: id.to_string(),
                bytes: size,
                migratable: size <= TG_UPLOAD_MAX,
                skip_reason: "单篇正文超过 TG Bot API sendDocument 上限（50MB）",
            }).collect())
        }
        _ => Err(AppError::BadRequest("未知迁移类型".into())),
    }
}

struct Preflight {
    total_items: i64,
    eligible_items: i64,
    skipped_items: i64,
    total_bytes: i64,
    eligible_bytes: i64,
    skipped_bytes: i64,
    disk_total_bytes: Option<u64>,
    disk_free_bytes: Option<u64>,
    disk_needed_bytes: Option<u64>,
    disk_reserve_bytes: u64,
    disk_ok: bool,
    tg_configured: bool,
    ok_to_proceed: bool,
    messages: Vec<String>,
    skipped: Vec<Value>,
    excludes: Vec<&'static str>,
}

async fn compute_preflight(pool: &sqlx::SqlitePool, cfg: &std::sync::Arc<crate::config::Config>, kind: &str) -> Result<Preflight, AppError> {
    let s = settings::load(pool, cfg).await?;
    let candidates = gather_candidates(pool, kind).await?;
    let tg_configured = !s.tg_bot_token.is_empty() && !s.tg_chat_id.is_empty();

    let total_items = candidates.len() as i64;
    let total_bytes: i64 = candidates.iter().map(|c| c.bytes).sum();
    let eligible_items = candidates.iter().filter(|c| c.migratable).count() as i64;
    let skipped_items = total_items - eligible_items;
    let eligible_bytes: i64 = candidates.iter().filter(|c| c.migratable).map(|c| c.bytes).sum();
    let skipped_bytes = total_bytes - eligible_bytes;

    let mut messages: Vec<String> = Vec::new();
    let mut ok = true;

    // TG 侧要求
    if kind != "media_to_disk" && !tg_configured {
        ok = false;
        messages.push("Telegram 未配置 Bot Token / Chat ID：请先在「图片与正文存储」里配置".into());
    }
    if kind == "media_to_disk" && !tg_configured {
        messages.push("Telegram 未配置：只能迁移本地缓存已命中的项，其余将失败；建议先配置 TG".into());
    }

    // 磁盘空间（只对 TG→磁盘 硬约束）
    let disk_needed = if kind == "media_to_disk" { Some((eligible_bytes.max(0) as u64) + eligible_bytes.max(0) as u64 / 100) } else { None }; // +1% 校验开销
    let space = disk_space(upload_root(cfg).as_path());
    let total_disk = space.map(|(t, _)| t);
    let free = space.map(|(_, f)| f);
    let mut disk_ok = true;
    if let Some(needed) = disk_needed {
        match free {
            Some(f) => {
                disk_ok = f >= needed + DISK_RESERVE_BYTES;
                if !disk_ok {
                    ok = false;
                    messages.push(format!(
                        "磁盘空间不足：需回搬约 {}（待迁媒体 {}）｜探测到剩余 {} / 共 {}；至少需要再留 512MB 余量。请先媒体→TG 释放磁盘，或清理后再试",
                        fmt_bytes(needed + DISK_RESERVE_BYTES), fmt_bytes(needed), fmt_bytes(f), fmt_bytes(total_disk.unwrap_or(0)),
                    ));
                } else {
                    messages.push(format!(
                        "磁盘空间充足：需回搬约 {}｜探测到剩余 {} / 共 {}（另保留 512MB 余量）",
                        fmt_bytes(needed), fmt_bytes(f), fmt_bytes(total_disk.unwrap_or(0)),
                    ));
                }
            }
            None => {
                disk_ok = false;
                ok = false;
                messages.push("无法自动检测磁盘可用空间（df 不可用），为安全起见不允许开始迁移；请修复检测环境后重试".into());
            }
        }
    } else if let Some(f) = free {
        if f < 1024 * 1024 * 1024 {
            messages.push(format!("提示：探测到磁盘剩余 {} / 共 {}，偏紧，建议关注（本方向迁移本身不额外占盘，缓存有 LRU 上限）", fmt_bytes(f), fmt_bytes(total_disk.unwrap_or(0))));
        }
    }

    if skipped_items > 0 {
        messages.push(format!("将跳过 {} 项（合计 {}），原因见下方列表", skipped_items, fmt_bytes(skipped_bytes.max(0) as u64)));
    }
    if kind == "media_to_tg" {
        messages.push("迁移成功后会立即清理对应本地缓存，磁盘占用只会减少".into());
    }

    let skipped: Vec<Value> = candidates.iter().filter(|c| !c.migratable).take(20).map(|c| json!({
        "id": c.label,
        "size": c.bytes,
        "reason": c.skip_reason,
    })).collect();

    Ok(Preflight {
        total_items, eligible_items, skipped_items,
        total_bytes, eligible_bytes, skipped_bytes,
        disk_total_bytes: total_disk,
        disk_free_bytes: free,
        disk_needed_bytes: disk_needed,
        disk_reserve_bytes: DISK_RESERVE_BYTES,
        disk_ok,
        tg_configured,
        ok_to_proceed: ok,
        messages,
        skipped,
        excludes: exclusion_notes(kind),
    })
}

fn fmt_bytes(n: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * KB;
    const GB: u64 = 1024 * MB;
    if n >= GB { format!("{:.2} GB", n as f64 / GB as f64) }
    else if n >= MB { format!("{:.1} MB", n as f64 / MB as f64) }
    else if n >= KB { format!("{:.1} KB", n as f64 / KB as f64) }
    else { format!("{} B", n) }
}

/// ftype for JSON
fn preflight_json(p: Preflight) -> Value {
    json!({
        "total_items": p.total_items,
        "eligible_items": p.eligible_items,
        "skipped_items": p.skipped_items,
        "total_bytes": p.total_bytes,
        "eligible_bytes": p.eligible_bytes,
        "skipped_bytes": p.skipped_bytes,
        "disk_total_bytes": p.disk_total_bytes,
        "disk_free_bytes": p.disk_free_bytes,
        "disk_needed_bytes": p.disk_needed_bytes,
        "disk_reserve_bytes": p.disk_reserve_bytes,
        "disk_ok": p.disk_ok,
        "tg_configured": p.tg_configured,
        "ok_to_proceed": p.ok_to_proceed,
        "messages": p.messages,
        "skipped": p.skipped,
        "excludes": p.excludes,
    })
}

/// POST /api/admin/storage/preflight —— 迁移前预检（只读）
pub async fn preflight(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
    Json(input): Json<PreflightInput>,
) -> Result<impl IntoResponse, AppError> {
    let kind = input.kind.trim().to_string();
    if !matches!(kind.as_str(), "media_to_tg" | "media_to_disk" | "posts_mirror") {
        return Err(AppError::BadRequest("未知迁移类型".into()));
    }
    let running: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM migration_jobs WHERE status = 'running'")
        .fetch_one(&state.pool).await?;
    if running > 0 {
        return Err(AppError::Conflict("已有迁移任务在运行，请等待其完成或先取消".into()));
    }
    let pf = compute_preflight(&state.pool, &state.cfg, &kind).await?;
    Ok(Json(preflight_json(pf)))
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
    let space = disk_space(upload_root(&state.cfg).as_path());

    Ok(Json(json!({
        "storage_mode": s.storage_mode,
        "tg_configured": !s.tg_bot_token.is_empty() && !s.tg_chat_id.is_empty(),
        "disk_media": disk_media,
        "tg_media": tg_media,
        "media_bytes": media_bytes,
        "posts": posts,
        "posts_synced": posts_synced,
        "cache_bytes": cache_bytes,
        "cache_cap_bytes": crate::storage::cache_cap_bytes(&state.cfg),
        "disk_total_bytes": space.map(|(t, _)| t),
        "disk_free_bytes": space.map(|(_, f)| f),
    })))
}

/// GET /api/admin/storage/jobs —— 最近 10 个迁移任务
pub async fn list_jobs(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(i64, String, String, String, i64, i64, i64, i64, i64, i64, Option<String>, String, String)> = sqlx::query_as(
        "SELECT id, kind, direction, status, total, done, failed, skipped, bytes_done, bytes_total, last_error, created_at, updated_at
         FROM migration_jobs ORDER BY id DESC LIMIT 10",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(json!({
        "jobs": rows.into_iter().map(|(id, kind, direction, status, total, done, failed, skipped, bytes_done, bytes_total, last_error, created_at, updated_at)| json!({
            "id": id, "kind": kind, "direction": direction, "status": status,
            "total": total, "done": done, "failed": failed, "skipped": skipped,
            "bytes_done": bytes_done, "bytes_total": bytes_total,
            "last_error": last_error, "created_at": created_at, "updated_at": updated_at,
        })).collect::<Vec<_>>(),
    })))
}

/// POST /api/admin/storage/jobs/{id}/cancel —— 请求取消运行中的任务（下一个文件边界生效）
pub async fn cancel_job(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
    Path(id): Path<i64>,
) -> Result<impl IntoResponse, AppError> {
    let res = sqlx::query("UPDATE migration_jobs SET status = 'cancelled', updated_at = datetime('now') WHERE id = ? AND status = 'running'")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::BadRequest("任务不在运行中（或已结束）".into()));
    }
    Ok(Json(json!({ "ok": true })))
}

/// POST /api/admin/storage/migrate —— 发起迁移（一次一个；先服务端硬校验再启动）
pub async fn start_migrate(
    State(state): State<AppState>,
    _session: super::auth::AdminSession,
    Json(input): Json<MigrateInput>,
) -> Result<impl IntoResponse, AppError> {
    let kind = input.kind.trim().to_string();
    if !matches!(kind.as_str(), "media_to_tg" | "media_to_disk" | "posts_mirror") {
        return Err(AppError::BadRequest("未知迁移类型".into()));
    }
    let direction = if kind == "media_to_disk" { "to_disk" } else { "to_telegram" };

    // TG 侧硬约束
    let s = settings::load(&state.pool, &state.cfg).await?;
    if kind != "media_to_disk" && (s.tg_bot_token.is_empty() || s.tg_chat_id.is_empty()) {
        return Err(AppError::BadRequest("Telegram 未配置 Bot Token / Chat ID，无法迁移到 TG".into()));
    }

    // 服务端硬校验：磁盘空间（TG→磁盘）——前端预检可绕过，这里不能绕过
    let pf = compute_preflight(&state.pool, &state.cfg, &kind).await?;
    if !pf.ok_to_proceed {
        return Err(AppError::BadRequest(format!(
            "预检未通过：{}",
            pf.messages.join("；")
        )));
    }

    // 一次只允许一个任务
    let running: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM migration_jobs WHERE status = 'running'").fetch_one(&state.pool).await?;
    if running > 0 {
        return Err(AppError::Conflict("已有迁移任务在运行，请等待其完成或先取消".into()));
    }

    let res = sqlx::query("INSERT INTO migration_jobs (kind, direction, total, bytes_total) VALUES (?, ?, ?, ?)")
        .bind(&kind).bind(direction).bind(pf.total_items).bind(pf.total_bytes)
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
            let _ = sqlx::query("UPDATE migration_jobs SET status = 'failed', last_error = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'")
                .bind(e.to_string()).bind(job_id).execute(&pool).await;
            append_journal(&cfg, &json!({"kind":"migration","job":job_id,"error":e.to_string()}));
        }
    });

    Ok(Json(json!({
        "ok": true,
        "job_id": job_id,
        "total": pf.total_items,
        "eligible_items": pf.eligible_items,
        "skipped_items": pf.skipped_items,
        "total_bytes": pf.total_bytes,
    })))
}

/// 任务是否被取消（或外部改写状态）——运行器据此在文件边界停止。
async fn job_stop_requested(pool: &sqlx::SqlitePool, job_id: i64) -> bool {
    match sqlx::query_scalar::<_, String>("SELECT status FROM migration_jobs WHERE id = ?")
        .bind(job_id)
        .fetch_optional(pool)
        .await
    {
        Ok(Some(status)) => status != "running",
        _ => true, // 任务行没了：停止
    }
}

async fn job_tick(pool: &sqlx::SqlitePool, job_id: i64, ok: bool, err: Option<String>, bytes: i64) {
    if ok {
        let _ = sqlx::query("UPDATE migration_jobs SET done = done + 1, bytes_done = bytes_done + ?, updated_at = datetime('now') WHERE id = ?")
            .bind(bytes).bind(job_id).execute(pool).await;
    } else {
        let _ = sqlx::query("UPDATE migration_jobs SET failed = failed + 1, bytes_done = bytes_done + ?, last_error = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(bytes).bind(err.unwrap_or_else(|| "未知错误".into())).bind(job_id).execute(pool).await;
    }
}

async fn job_skip(pool: &sqlx::SqlitePool, job_id: i64, bytes: i64) {
    let _ = sqlx::query("UPDATE migration_jobs SET skipped = skipped + 1, bytes_done = bytes_done + ?, updated_at = datetime('now') WHERE id = ?")
        .bind(bytes).bind(job_id).execute(pool).await;
}

async fn job_finish(pool: &sqlx::SqlitePool, job_id: i64) {
    let failed: i64 = sqlx::query_scalar("SELECT failed FROM migration_jobs WHERE id = ?")
        .bind(job_id).fetch_one(pool).await.unwrap_or(0);
    let status = if failed > 0 { "failed" } else { "done" };
    // 不覆盖 cancelled 等外部改写的状态
    let _ = sqlx::query("UPDATE migration_jobs SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'")
        .bind(status).bind(job_id).execute(pool).await;
}

/// 媒体：磁盘 → TG（写 TG → getFile 校验 → 翻转 storage → 删磁盘文件与缓存）
async fn media_to_tg(pool: &sqlx::SqlitePool, cfg: &std::sync::Arc<crate::config::Config>, job_id: i64) -> Result<(), AppError> {
    let s = settings::load(pool, cfg).await?;
    let rows: Vec<(String, i64)> = sqlx::query_as("SELECT sha256, size FROM media WHERE storage = 'disk' ORDER BY id").fetch_all(pool).await?;
    for (sha, size) in rows {
        if job_stop_requested(pool, job_id).await { return Ok(()); }
        if size > TG_DOWNLOAD_MAX {
            job_skip(pool, job_id, size).await;
            continue;
        }
        let path = disk_file(cfg, &sha);
        let cipher = match std::fs::read(&path) {
            Ok(b) => b,
            Err(_) => { job_tick(pool, job_id, false, Some(format!("磁盘文件缺失：{sha}")), size).await; continue; }
        };
        // 先落缓存，TG 失败也不丢图（之后若成功会立刻删掉，不占盘）
        if let Err(e) = std::fs::create_dir_all(cache_dir(cfg)).and_then(|_| std::fs::write(cache_file(cfg, &sha), &cipher)) {
            job_tick(pool, job_id, false, Some(format!("写缓存失败：{e}")), size).await; continue;
        }
        let cache_path = cache_file(cfg, &sha);
        match tg_send_document(pool, &s.tg_bot_token, &s.tg_chat_id, &format!("{sha}.bin"), cipher, &format!("blog-media:{sha}")).await {
            Ok((file_id, message_id)) => {
                // getFile 校验可下载
                let verify = tg_api(pool, &s.tg_bot_token, "getFile", None, Some(vec![("file_id", file_id.clone())])).await;
                if verify.is_err() {
                    let _ = std::fs::remove_file(&cache_path);
                    job_tick(pool, job_id, false, Some("getFile 校验失败".into()), size).await; continue;
                }
                sqlx::query("UPDATE media SET storage = 'telegram', ref = ? WHERE sha256 = ? AND storage = 'disk'")
                    .bind(format!("{file_id}:{message_id}")).bind(&sha).execute(pool).await?;
                let _ = std::fs::remove_file(&path);
                // 关键：上 TG 之后本地不再保留副本（缓存有 LRU 兜底），磁盘只会变小
                let _ = std::fs::remove_file(&cache_path);
                append_journal(cfg, &json!({"kind":"migration","dir":"media_to_tg","sha256":sha,"file_id":file_id,"message_id":message_id}));
                job_tick(pool, job_id, true, None, size).await;
            }
            Err(e) => {
                let _ = std::fs::remove_file(&cache_path);
                job_tick(pool, job_id, false, Some(e.to_string()), size).await;
            }
        }
    }
    evict_cache_to_cap(cfg);
    job_finish(pool, job_id).await;
    Ok(())
}

/// 媒体：TG → 磁盘（getFile/缓存取回 → 解密 sha256 校验 → 写磁盘 → 翻转 storage → 删 TG 消息，尽力）
async fn media_to_disk(pool: &sqlx::SqlitePool, cfg: &std::sync::Arc<crate::config::Config>, content_key: &[u8; crypto::KEY_LEN], job_id: i64) -> Result<(), AppError> {
    let s = settings::load(pool, cfg).await?;
    let key = media_key(content_key);
    let rows: Vec<(String, String, i64)> = sqlx::query_as("SELECT sha256, ref, size FROM media WHERE storage = 'telegram' ORDER BY id").fetch_all(pool).await?;

    // 运行时再校验一次可用空间（防止预检之后被其他数据占满）
    let remaining_bytes: i64 = rows.iter().filter(|(_, _, size)| *size <= TG_DOWNLOAD_MAX).map(|r| r.2).sum();
    let free = disk_free_bytes(upload_root(cfg).as_path());
    if let Some(f) = free {
        if (f as i64) < remaining_bytes + DISK_RESERVE_BYTES as i64 {
            return Err(AppError::BadRequest(format!(
                "磁盘空间不足：需 {}，可用 {}（含 512MB 余量不足）。请先清理或分批迁移",
                fmt_bytes((remaining_bytes + DISK_RESERVE_BYTES as i64).max(0) as u64),
                fmt_bytes(f),
            )));
        }
    }

    for (idx, (sha, reference, size)) in rows.into_iter().enumerate() {
        if job_stop_requested(pool, job_id).await { return Ok(()); }
        // 每 25 个文件复查一次余量，防止过程中被写满
        if idx > 0 && idx % 25 == 0 {
            if let Some(f) = disk_free_bytes(upload_root(cfg).as_path()) {
                if f < DISK_RESERVE_BYTES {
                    return Err(AppError::BadRequest(format!(
                        "迁移中止：磁盘只剩 {}，不足以安全继续（已完成的文件不会丢失，清理空间后可重新发起）",
                        fmt_bytes(f),
                    )));
                }
            }
        }
        if size > TG_DOWNLOAD_MAX {
            job_skip(pool, job_id, size).await;
            continue;
        }
        let cipher = match std::fs::read(cache_file(cfg, &sha)) {
            Ok(b) => Some(b),
            Err(_) => {
                let file_id = reference.split(':').next().unwrap_or("").to_string();
                if file_id.is_empty() || s.tg_bot_token.is_empty() {
                    None
                } else {
                    match tg_download(pool, &s.tg_bot_token, &file_id).await {
                        Ok(b) => Some(b),
                        Err(e) => { job_tick(pool, job_id, false, Some(e.to_string()), size).await; None }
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
            job_tick(pool, job_id, false, Some(format!("校验失败（sha256/解密不匹配）：{sha}")), size).await; continue;
        }
        // 原子写磁盘
        let tmp = disk_file(cfg, &format!("{sha}.tmp-{}", std::process::id()));
        if let Err(e) = std::fs::write(&tmp, &cipher).and_then(|_| std::fs::rename(&tmp, disk_file(cfg, &sha))) {
            let _ = std::fs::remove_file(&tmp);
            job_tick(pool, job_id, false, Some(format!("写磁盘失败：{e}")), size).await; continue;
        }
        sqlx::query("UPDATE media SET storage = 'disk', ref = ? WHERE sha256 = ? AND storage = 'telegram'")
            .bind(format!("{sha}.bin")).bind(&sha).execute(pool).await?;
        let _ = std::fs::remove_file(cache_file(cfg, &sha));
        // 尽力删 TG 消息（真正的「搬走」）；失败只记日志不阻塞
        if let Some(msg_id) = reference.split(':').nth(1).and_then(|v| v.parse::<i64>().ok()) {
            if msg_id > 0 && !s.tg_bot_token.is_empty() {
                let _ = tg_api(pool, &s.tg_bot_token, "deleteMessage", None, Some(vec![("chat_id", s.tg_chat_id.clone()), ("message_id", msg_id.to_string())])).await;
            }
        }
        append_journal(cfg, &json!({"kind":"migration","dir":"media_to_disk","sha256":sha}));
        job_tick(pool, job_id, true, None, size).await;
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
        if job_stop_requested(pool, job_id).await { return Ok(()); }
        let size = cipher.len() as i64;
        if size > TG_UPLOAD_MAX {
            job_skip(pool, job_id, size).await;
            continue;
        }
        match tg_send_document(pool, &s.tg_bot_token, &s.tg_chat_id, &format!("post-{slug}.enc"), cipher, &format!("blog-post:{slug}:{updated_at}")).await {
            Ok((file_id, message_id)) => {
                sqlx::query("UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?")
                    .bind(&file_id).bind(message_id).bind(id).execute(pool).await?;
                append_journal(cfg, &json!({"kind":"migration","dir":"posts_mirror","slug":slug,"file_id":file_id,"message_id":message_id}));
                job_tick(pool, job_id, true, None, size).await;
            }
            Err(e) => job_tick(pool, job_id, false, Some(e.to_string()), size).await,
        }
    }
    job_finish(pool, job_id).await;
    Ok(())
}
