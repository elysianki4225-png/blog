//! 匿名点赞：指纹 + IP 双重去重，防止同一个人给同一篇刷票。
//!
//! 设计：
//! - posts.like_count 为冗余计数（热门排序直接用）。
//! - post_likes 记录 (post_id, fp_hash, ip_hash)：fp_hash 做幂等切换（再点 = 取消），
//!   ip_hash 做跨指纹去重（同 post 同 ip 30 天内视为同一人）。
//! - 哈希 = sha256("<kind>:<like_salt>:<raw>")，salt 只存服务端 meta 表，永不出库。
//! - like_salt 在首次点赞时惰性生成（不影响启动迁移）。

use crate::{crypto, error::AppError, state::AppState};
use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct LikeInput {
    /// 前端生成的指纹（16–128 位可打印 ASCII）
    pub fingerprint: String,
}

#[derive(Deserialize)]
pub struct LikeQuery {
    /// 前端指纹（用于 GET 回显 liked 状态）
    pub fp: Option<String>,
}

#[derive(Serialize)]
pub struct LikeState {
    pub count: i64,
    pub liked: bool,
}

fn client_ip(headers: &HeaderMap) -> String {
    for name in ["cf-connecting-ip", "x-real-ip"] {
        if let Some(v) = headers.get(name).and_then(|v| v.to_str().ok()) {
            let v = v.trim();
            if !v.is_empty() {
                return v.to_string();
            }
        }
    }
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

fn hash_with_salt(salt: &str, kind: &str, raw: &str) -> String {
    crypto::sha256_hex(format!("{kind}:{salt}:{raw}").as_bytes())
}

async fn like_salt(pool: &sqlx::SqlitePool) -> Result<String, AppError> {
    if let Some(v) = sqlx::query_scalar::<_, String>("SELECT value FROM meta WHERE key = 'like_salt'")
        .fetch_optional(pool)
        .await?
    {
        return Ok(v);
    }
    let salt = hex::encode(rand::random::<[u8; 16]>());
    sqlx::query("INSERT INTO meta (key, value) VALUES ('like_salt', ?) ON CONFLICT(key) DO NOTHING")
        .bind(&salt)
        .execute(pool)
        .await?;
    Ok(sqlx::query_scalar::<_, String>("SELECT value FROM meta WHERE key = 'like_salt'")
        .fetch_one(pool)
        .await?)
}

fn valid_fingerprint(fp: &str) -> bool {
    let fp = fp.trim();
    (16..=128).contains(&fp.len()) && fp.bytes().all(|b| b.is_ascii_graphic() && b != b'|')
}

async fn post_id_of(pool: &sqlx::SqlitePool, slug: &str) -> Result<i64, AppError> {
    sqlx::query_scalar::<_, i64>("SELECT id FROM posts WHERE slug = ? AND published = 1")
        .bind(slug)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound)
}

async fn current_count(pool: &sqlx::SqlitePool, post_id: i64) -> Result<i64, AppError> {
    Ok(sqlx::query_scalar::<_, i64>("SELECT like_count FROM posts WHERE id = ?")
        .bind(post_id)
        .fetch_one(pool)
        .await?)
}

/// GET /api/posts/{slug}/like —— 返回点赞数；带 fp 时附 liked 状态
pub async fn get_like(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    Query(query): Query<LikeQuery>,
) -> Result<impl IntoResponse, AppError> {
    let post_id = post_id_of(&state.pool, &slug).await?;
    let count = current_count(&state.pool, post_id).await?;
    let liked = match query.fp.as_deref().map(str::trim).filter(|f| valid_fingerprint(f)) {
        Some(fp) => {
            let salt = like_salt(&state.pool).await?;
            let fp_hash = hash_with_salt(&salt, "fp", fp);
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM post_likes WHERE post_id = ? AND fp_hash = ?")
                .bind(post_id)
                .bind(&fp_hash)
                .fetch_one(&state.pool)
                .await?
                > 0
        }
        None => false,
    };
    Ok(Json(LikeState { count, liked }))
}

/// POST /api/posts/{slug}/like —— 切换点赞（幂等）
pub async fn toggle_like(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    headers: HeaderMap,
    Json(input): Json<LikeInput>,
) -> Result<impl IntoResponse, AppError> {
    let fingerprint = input.fingerprint.trim().to_string();
    if !valid_fingerprint(&fingerprint) {
        return Err(AppError::BadRequest("指纹格式非法".into()));
    }
    let post_id = post_id_of(&state.pool, &slug).await?;
    let salt = like_salt(&state.pool).await?;
    let fp_hash = hash_with_salt(&salt, "fp", &fingerprint);
    let ip_hash = hash_with_salt(&salt, "ip", &client_ip(&headers));

    // 1) 同 (post, fp) 已存在 → 取消点赞
    let existing: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM post_likes WHERE post_id = ? AND fp_hash = ? LIMIT 1")
            .bind(post_id)
            .bind(&fp_hash)
            .fetch_optional(&state.pool)
            .await?;
    if existing.is_some() {
        sqlx::query("DELETE FROM post_likes WHERE post_id = ? AND fp_hash = ?")
            .bind(post_id)
            .bind(&fp_hash)
            .execute(&state.pool)
            .await?;
        sqlx::query("UPDATE posts SET like_count = MAX(like_count - 1, 0) WHERE id = ?")
            .bind(post_id)
            .execute(&state.pool)
            .await?;
        return Ok(Json(LikeState { count: current_count(&state.pool, post_id).await?, liked: false }));
    }

    // 2) 同 post 同 IP 30 天内已有点赞（换了指纹）→ 视为同一个人，拒绝
    let ip_dup: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM post_likes WHERE post_id = ? AND ip_hash = ? AND created_at > datetime('now', '-30 days')",
    )
    .bind(post_id)
    .bind(&ip_hash)
    .fetch_one(&state.pool)
    .await?;
    if ip_dup > 0 {
        return Err(AppError::TooManyRequests);
    }

    // 3) 同 IP 10 分钟内 20 次封顶（防机器刷）
    let recent: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM post_likes WHERE ip_hash = ? AND created_at > datetime('now', '-10 minutes')",
    )
    .bind(&ip_hash)
    .fetch_one(&state.pool)
    .await?;
    if recent >= 20 {
        return Err(AppError::TooManyRequests);
    }

    // 并发兜底：同 (post, fp) 已存在时静默忽略（点赞幂等）
    let res = sqlx::query("INSERT OR IGNORE INTO post_likes (post_id, fp_hash, ip_hash) VALUES (?, ?, ?)")
        .bind(post_id)
        .bind(&fp_hash)
        .bind(&ip_hash)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 1 {
        sqlx::query("UPDATE posts SET like_count = like_count + 1 WHERE id = ?")
            .bind(post_id)
            .execute(&state.pool)
            .await?;
    }
    Ok(Json(LikeState { count: current_count(&state.pool, post_id).await?, liked: true }))
}
