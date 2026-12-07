//! 管理端 API：登录/会话、文章 CRUD、Markdown 预览、统计、修改密码。

use crate::{
    db,
    error::AppError,
    markdown::render_markdown,
    models::{AdminStats, LoginInput, PasswordInput, PostInput, PreviewInput},
    state::AppState,
};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use serde_json::json;

use super::auth::{clear_session_cookie, session_cookie, AdminSession};
use super::common::{rows_to_summaries, PostRow};

const COLS: &str = "p.id, p.slug, p.title, p.excerpt, p.content_md, p.content_html, p.published, p.view_count, p.created_at, p.updated_at, p.published_at";

// ---------- 会话 ----------

/// POST /api/admin/login
pub async fn login(
    State(state): State<AppState>,
    Json(input): Json<LoginInput>,
) -> Result<impl IntoResponse, AppError> {
    {
        let limiter = state
            .login_limiter
            .lock()
            .map_err(|_| AppError::internal("limiter poisoned"))?;
        if limiter.is_limited() {
            return Err(AppError::TooManyRequests);
        }
    }

    let hash: Option<String> =
        db::get_meta(&state.pool, "admin_password_hash").await?;
    let ok = hash
        .as_deref()
        .map(|h| db::verify_password(&input.password, h))
        .unwrap_or(false);

    if !ok {
        let mut limiter = state
            .login_limiter
            .lock()
            .map_err(|_| AppError::internal("limiter poisoned"))?;
        limiter.record_failure();
        return Err(AppError::Unauthorized);
    }

    if let Ok(mut limiter) = state.login_limiter.lock() {
        limiter.reset();
    }

    let token = hex::encode(rand::random::<[u8; 32]>());
    sqlx::query("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))")
        .bind(&token)
        .execute(&state.pool)
        .await?;
    // 顺带清理过期会话
    let _ = sqlx::query("DELETE FROM sessions WHERE expires_at <= datetime('now')")
        .execute(&state.pool)
        .await;

    let cookie = session_cookie(&token, state.cfg.cookie_secure);
    Ok((
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(json!({ "ok": true })),
    ))
}

/// POST /api/admin/logout
pub async fn logout(
    State(state): State<AppState>,
    session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    sqlx::query("DELETE FROM sessions WHERE token = ?")
        .bind(&session.token)
        .execute(&state.pool)
        .await?;
    let cookie = clear_session_cookie(state.cfg.cookie_secure);
    Ok((
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(json!({ "ok": true })),
    ))
}

/// GET /api/admin/me
pub async fn me(_session: AdminSession) -> impl IntoResponse {
    Json(json!({ "ok": true }))
}

// ---------- 文章 CRUD ----------

/// GET /api/admin/posts —— 含草稿，按最近更新倒序
pub async fn list_all_posts(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<Json<serde_json::Value>, AppError> {
    let sql = format!("SELECT {COLS} FROM posts p ORDER BY p.updated_at DESC, p.id DESC");
    let rows = sqlx::query_as::<_, PostRow>(&sql)
        .fetch_all(&state.pool)
        .await?;
    let posts = rows_to_summaries(&state.pool, rows).await?;
    Ok(Json(json!({ "posts": posts })))
}

/// POST /api/admin/posts
pub async fn create_post(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<PostInput>,
) -> Result<(StatusCode, Json<serde_json::Value>), AppError> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::BadRequest("标题不能为空".to_string()));
    }
    let slug = resolve_slug(input.slug.as_deref(), &title)?;
    let tags = normalize_tags(input.tags);
    let html = render_markdown(&input.content_md);

    let mut tx = state.pool.begin().await?;
    let result = sqlx::query(
        "INSERT INTO posts (slug, title, excerpt, content_md, content_html, published, published_at)
         VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END)",
    )
    .bind(&slug)
    .bind(&title)
    .bind(input.excerpt.trim())
    .bind(&input.content_md)
    .bind(&html)
    .bind(input.published as i64)
    .bind(input.published as i64)
    .execute(&mut *tx)
    .await;

    let result = result.map_err(map_slug_conflict)?;
    let post_id = result.last_insert_rowid();
    sync_tags(&mut tx, post_id, &tags).await?;
    tx.commit().await?;

    Ok((
        StatusCode::CREATED,
        Json(json!({ "ok": true, "id": post_id, "slug": slug })),
    ))
}

/// PUT /api/admin/posts/{id}
pub async fn update_post(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
    Json(input): Json<PostInput>,
) -> Result<Json<serde_json::Value>, AppError> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::BadRequest("标题不能为空".to_string()));
    }

    let existing: Option<(String, i64)> =
        sqlx::query_as("SELECT slug, published FROM posts WHERE id = ?")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?;
    let (old_slug, old_published) = existing.ok_or(AppError::NotFound)?;

    let slug = match input.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => validate_slug(s)?.to_string(),
        None => old_slug,
    };
    let tags = normalize_tags(input.tags);
    let html = render_markdown(&input.content_md);
    let publish_now = input.published && old_published == 0;

    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE posts SET
            slug = ?, title = ?, excerpt = ?, content_md = ?, content_html = ?,
            published = ?, updated_at = datetime('now'),
            published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END
         WHERE id = ?",
    )
    .bind(&slug)
    .bind(&title)
    .bind(input.excerpt.trim())
    .bind(&input.content_md)
    .bind(&html)
    .bind(input.published as i64)
    .bind(publish_now as i64)
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(map_slug_conflict)?;

    sqlx::query("DELETE FROM post_tags WHERE post_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sync_tags(&mut tx, id, &tags).await?;
    tx.commit().await?;

    Ok(Json(json!({ "ok": true, "slug": slug })))
}

/// DELETE /api/admin/posts/{id}
pub async fn delete_post(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let result = sqlx::query("DELETE FROM posts WHERE id = ?")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(json!({ "ok": true })))
}

/// POST /api/admin/preview
pub async fn preview(
    _session: AdminSession,
    Json(input): Json<PreviewInput>,
) -> impl IntoResponse {
    Json(json!({ "html": render_markdown(&input.content_md) }))
}

/// GET /api/admin/stats
pub async fn stats(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<Json<AdminStats>, AppError> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts")
        .fetch_one(&state.pool)
        .await?;
    let published: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts WHERE published = 1")
        .fetch_one(&state.pool)
        .await?;
    let total_views: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(view_count), 0) FROM posts")
            .fetch_one(&state.pool)
            .await?;
    let tag_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tags")
        .fetch_one(&state.pool)
        .await?;
    let sql = format!(
        "SELECT {COLS} FROM posts p ORDER BY p.updated_at DESC, p.id DESC LIMIT 5"
    );
    let rows = sqlx::query_as::<_, PostRow>(&sql)
        .fetch_all(&state.pool)
        .await?;
    let recent = rows_to_summaries(&state.pool, rows).await?;

    Ok(Json(AdminStats {
        total_posts: total,
        published,
        drafts: total - published,
        total_views,
        tag_count,
        recent,
    }))
}

/// POST /api/admin/password
pub async fn change_password(
    State(state): State<AppState>,
    session: AdminSession,
    Json(input): Json<PasswordInput>,
) -> Result<Json<serde_json::Value>, AppError> {
    if input.next.len() < 8 {
        return Err(AppError::BadRequest("新密码至少 8 个字符".to_string()));
    }
    let hash: Option<String> = db::get_meta(&state.pool, "admin_password_hash").await?;
    let ok = hash
        .as_deref()
        .map(|h| db::verify_password(&input.current, h))
        .unwrap_or(false);
    if !ok {
        return Err(AppError::BadRequest("当前密码不正确".to_string()));
    }
    let new_hash = db::hash_password(&input.next)?;
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES ('admin_password_hash', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(&new_hash)
    .execute(&state.pool)
    .await?;
    // 修改密码后吊销其它会话，保留当前会话。
    sqlx::query("DELETE FROM sessions WHERE token != ?")
        .bind(&session.token)
        .execute(&state.pool)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

/// GET /api/admin/posts/{id} —— 单篇完整文章（含草稿），供编辑器加载
pub async fn get_post_admin(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let sql = format!("SELECT {COLS} FROM posts p WHERE p.id = ?");
    let row: Option<PostRow> = sqlx::query_as::<_, PostRow>(&sql)
        .bind(id)
        .fetch_optional(&state.pool)
        .await?;
    let row = row.ok_or(AppError::NotFound)?;
    let tags = db::tags_of(&state.pool, row.id).await?;
    let (content_md, content_html) = (row.content_md.clone(), row.content_html.clone());
    let summary = row.into_summary(tags);
    Ok(Json(json!({
        #[serde(flatten)]
        "post": summary,
    })))
}

// 注意：上面 serde flatten 在 json! 里不生效，改为手动拼装。
/// GET /api/admin/posts/{id} —— 单篇完整文章（含草稿），供编辑器加载
/// （保留此单一实现）
#[allow(dead_code)]
fn _placeholder() {}

/// POST /api/admin/posts/{id}/toggle-publish —— 快速切换发布状态
pub async fn toggle_publish(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let row: Option<(i64,)> = sqlx::query_as("SELECT published FROM posts WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?;
    let (published,) = row.ok_or(AppError::NotFound)?;
    let new_value = if published != 0 { 0 } else { 1 };
    sqlx::query(
        "UPDATE posts SET published = ?, updated_at = datetime('now'),
            published_at = CASE WHEN ? = 1 AND published_at IS NULL THEN datetime('now') ELSE published_at END
         WHERE id = ?",
    )
    .bind(new_value)
    .bind(new_value)
    .bind(id)
    .execute(&state.pool)
    .await?;
    Ok(Json(json!({ "ok": true, "published": new_value == 1 })))
}

/// GET /api/admin/posts/{id} —— 单篇完整文章（含草稿），供编辑器加载
pub async fn get_post_admin(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<Json<crate::models::PostFull>, AppError> {
    let sql = format!("SELECT {COLS} FROM posts p WHERE p.id = ?");
    let row: Option<PostRow> = sqlx::query_as::<_, PostRow>(&sql)
        .bind(id)
        .fetch_optional(&state.pool)
        .await?;
    let row = row.ok_or(AppError::NotFound)?;
    let tags = db::tags_of(&state.pool, row.id).await?;
    let (content_md, content_html) = (row.content_md.clone(), row.content_html.clone());
    let summary = row.into_summary(tags);
    Ok(Json(crate::models::PostFull {
        summary,
        content_md,
        content_html,
    }))
}

// ---------- 内部辅助 ----------

fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tags.into_iter()
        .map(|t| t.trim().trim_start_matches('#').trim().to_string())
        .filter(|t| !t.is_empty() && t.chars().count() <= 32)
        .filter(|t| seen.insert(t.clone()))
        .take(10)
        .collect()
}

fn validate_slug(slug: &str) -> Result<&str, AppError> {
    let ok = !slug.is_empty()
        && slug.len() <= 128
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.contains("--");
    if ok {
        Ok(slug)
    } else {
        Err(AppError::BadRequest(
            "slug 只能包含小写字母、数字和单个连字符（不以连字符开头/结尾）".to_string(),
        ))
    }
}

fn resolve_slug(provided: Option<&str>, title: &str) -> Result<String, AppError> {
    if let Some(s) = provided.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(validate_slug(s)?.to_string());
    }
    // 从标题生成：保留 ASCII 小写字母数字，其余折叠成连字符
    let mut slug = String::with_capacity(title.len());
    let mut last_dash = true; // 防止开头出现连字符
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Ok(format!("post-{ts}"))
    } else {
        Ok(slug.chars().take(128).collect())
    }
}

fn map_slug_conflict(e: sqlx::Error) -> AppError {
    match &e {
        sqlx::Error::Database(db_err) => {
            let msg = db_err.message().to_lowercase();
            if msg.contains("unique") && msg.contains("slug") {
                return AppError::Conflict("slug 已被占用，请换一个".to_string());
            }
            AppError::Sqlx(e)
        }
        _ => AppError::Sqlx(e),
    }
}

async fn sync_tags(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    post_id: i64,
    tags: &[String],
) -> Result<(), AppError> {
    for tag in tags {
        sqlx::query("INSERT OR IGNORE INTO tags (name) VALUES (?)")
            .bind(tag)
            .execute(&mut **tx)
            .await?;
        let tag_id: i64 = sqlx::query_scalar("SELECT id FROM tags WHERE name = ?")
            .bind(tag)
            .fetch_one(&mut **tx)
            .await?;
        sqlx::query("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)")
            .bind(post_id)
            .bind(tag_id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}
