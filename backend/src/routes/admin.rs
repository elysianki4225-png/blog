//! 管理端 API：登录/会话、文章 CRUD、Markdown 预览、统计、修改密码。

use crate::{
    crypto, db, effects,
    error::AppError,
    markdown::render_markdown,
    models::{AdminListParams, AdminStats, LoginInput, PasswordInput, PostInput, PreviewInput},
    settings,
    state::AppState,
    storage,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;

use super::auth::{clear_session_cookie, session_cookie, AdminSession};
use super::common::{rows_to_summaries, PostRow};

const COLS: &str = "p.id, p.slug, p.title, p.excerpt, p.published, p.view_count, p.like_count, p.created_at, p.updated_at, p.published_at";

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

/// GET /api/admin/me —— 会话 + 站点设置摘要（前端向导/主题色引导用）
pub async fn me(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let s = settings::load(&state.pool, &state.cfg).await?;
    Ok(Json(json!({
        "ok": true,
        "site_name": s.site_name,
        "accent": s.accent,
        "storage_mode": s.storage_mode,
        "setup_completed": s.setup_completed,
    })))
}

// ---------- 文章 CRUD ----------

/// GET /api/admin/posts?q=&page=&per_page= —— 服务端分页 + 搜索（含草稿）
pub async fn list_all_posts(
    State(state): State<AppState>,
    _session: AdminSession,
    Query(params): Query<AdminListParams>,
) -> Result<Json<serde_json::Value>, AppError> {
    let page = params.page.unwrap_or(1).clamp(1, 100_000);
    let per_page = params.per_page.unwrap_or(20).clamp(1, 100);
    let offset = (page - 1) * per_page;
    let keyword = params.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);

    // 过滤条件：FTS 命中优先；正文已加密，非 FTS 时退化为标题/摘要 LIKE
    let mut wheres: Vec<String> = Vec::new();
    let mut binds: Vec<String> = Vec::new();
    let mut id_binds: Vec<i64> = Vec::new();
    match params.status.as_deref().map(str::trim) {
        Some("published") => wheres.push("p.published = 1".to_string()),
        Some("draft") => wheres.push("p.published = 0".to_string()),
        _ => {}
    }
    if let Some(text) = &keyword {
        let fts_ids = db::fts_search(&state.pool, state.cfg.fts_enabled, text).await;
        if state.cfg.fts_enabled && fts_ids.len() <= 5000 {
            if fts_ids.is_empty() {
                wheres.push("0 = 1".to_string());
            } else {
                let placeholders = fts_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                wheres.push(format!("p.id IN ({placeholders})"));
                id_binds = fts_ids;
            }
        } else {
            wheres.push("(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%')".to_string());
            binds.push(text.clone());
            binds.push(text.clone());
        }
    }
    let where_sql = if wheres.is_empty() { "1 = 1".to_string() } else { wheres.join(" AND ") };

    let count_sql = format!("SELECT COUNT(*) FROM posts p WHERE {where_sql}");
    let mut q = sqlx::query_scalar::<_, i64>(&count_sql);
    for b in &binds { q = q.bind(b); }
    for id in &id_binds { q = q.bind(id); }
    let total: i64 = q.fetch_one(&state.pool).await?;

    let list_sql = format!(
        "SELECT {COLS} FROM posts p WHERE {where_sql} ORDER BY p.updated_at DESC, p.id DESC LIMIT ? OFFSET ?"
    );
    let mut q = sqlx::query_as::<_, PostRow>(&list_sql);
    for b in &binds { q = q.bind(b); }
    for id in &id_binds { q = q.bind(id); }
    let rows = q.bind(per_page).bind(offset).fetch_all(&state.pool).await?;
    let posts = rows_to_summaries(&state.pool, rows).await?;

    Ok(Json(json!({ "posts": posts, "total": total, "page": page, "per_page": per_page })))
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
    let post_key = db::post_key(&state.content_key);
    let cipher = crypto::encrypt_str(&post_key, &input.content_md)?;

    let category_id = resolve_category_id(&state.pool, input.category.as_deref()).await?;
    let effect_preset = effects::validate_preset(input.effect_preset.as_deref())?;
    let effect_css = effects::scope_css(input.effect_css.as_deref())?;
    let effect_js = effects::validate_js(input.effect_js.as_deref())?;

    let mut tx = state.pool.begin().await?;
    let result = sqlx::query(
        "INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at, category_id, effect_preset, effect_css, effect_js)
         VALUES (?, ?, ?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END, ?, ?, ?, ?)",
    )
    .bind(&slug)
    .bind(&title)
    .bind(input.excerpt.trim())
    .bind(&cipher)
    .bind(input.published as i64)
    .bind(input.published as i64)
    .bind(category_id)
    .bind(&effect_preset)
    .bind(&effect_css)
    .bind(&effect_js)
    .execute(&mut *tx)
    .await;

    let result = result.map_err(map_slug_conflict)?;
    let post_id = result.last_insert_rowid();
    sync_tags(&mut tx, post_id, &tags).await?;
    tx.commit().await?;
    db::fts_upsert(&state.pool, state.cfg.fts_enabled, post_id, &title, input.excerpt.trim(), &input.content_md).await;
    spawn_post_mirror(&state, post_id, slug.clone(), cipher);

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
    let category_id = if input.category.is_some() {
        Some(resolve_category_id(&state.pool, input.category.as_deref()).await?)
    } else {
        None
    };
    let effect_preset = effects::validate_preset(input.effect_preset.as_deref())?;
    let effect_css = effects::scope_css(input.effect_css.as_deref())?;
    let effect_js = effects::validate_js(input.effect_js.as_deref())?;
    let post_key = db::post_key(&state.content_key);
    let cipher = crypto::encrypt_str(&post_key, &input.content_md)?;
    let publish_now = input.published && old_published == 0;

    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE posts SET
            slug = ?, title = ?, excerpt = ?, content_cipher = ?,
            published = ?, updated_at = datetime('now'),
            published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END,
            effect_preset = ?, effect_css = ?, effect_js = ?
         WHERE id = ?",
    )
    .bind(&slug)
    .bind(&title)
    .bind(input.excerpt.trim())
    .bind(&cipher)
    .bind(input.published as i64)
    .bind(publish_now as i64)
    .bind(&effect_preset)
    .bind(&effect_css)
    .bind(&effect_js)
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(map_slug_conflict)?;
    if input.category.is_some() {
        sqlx::query("UPDATE posts SET category_id = ? WHERE id = ?")
            .bind(category_id.flatten())
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }

    sqlx::query("DELETE FROM post_tags WHERE post_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sync_tags(&mut tx, id, &tags).await?;
    tx.commit().await?;
    db::fts_upsert(&state.pool, state.cfg.fts_enabled, id, &title, input.excerpt.trim(), &input.content_md).await;
    spawn_post_mirror(&state, id, slug.clone(), cipher);

    Ok(Json(json!({ "ok": true, "slug": slug })))
}

/// DELETE /api/admin/posts/{id}
pub async fn delete_post(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg_message_id: Option<i64> = sqlx::query_scalar("SELECT tg_message_id FROM posts WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .flatten();
    let result = sqlx::query("DELETE FROM posts WHERE id = ?")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    db::fts_delete(&state.pool, state.cfg.fts_enabled, id).await;
    let pool = state.pool.clone();
    let cfg = state.cfg.clone();
    tokio::spawn(async move {
        storage::delete_post_from_telegram(pool, cfg, tg_message_id).await;
    });
    Ok(Json(json!({ "ok": true })))
}

/// 共享：把正文密文异步镜像到 Telegram（best-effort）。
fn spawn_post_mirror(state: &AppState, post_id: i64, slug: String, cipher: Vec<u8>) {
    let pool = state.pool.clone();
    let cfg = state.cfg.clone();
    tokio::spawn(async move {
        let updated: String = sqlx::query_scalar("SELECT updated_at FROM posts WHERE id = ?")
            .bind(post_id)
            .fetch_one(&pool)
            .await
            .unwrap_or_else(|_| "unknown".to_string());
        storage::mirror_post_to_telegram(pool, cfg, post_id, slug, updated, cipher).await;
    });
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
    let total_likes: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(like_count), 0) FROM posts")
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
        total_likes,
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
    let category = db::category_of(&state.pool, row.id).await?;
    let content_md = read_post_body(&state, row.id).await;
    let content_html = render_markdown(&content_md);
    let summary = row.into_summary(tags, category);
    let (effect_preset, effect_css, effect_js) = db::effects_of(&state.pool, id).await.unwrap_or_default();
    Ok(Json(crate::models::PostFull {
        summary,
        content_md,
        content_html,
        effect_preset,
        effect_css,
        effect_js,
    }))
}

/// 解密一篇正文；缺失/损坏时返回空串（编辑器可重新填写）。
async fn read_post_body(state: &AppState, post_id: i64) -> String {
    let cipher: Option<Vec<u8>> = sqlx::query_scalar("SELECT content_cipher FROM posts WHERE id = ?")
        .bind(post_id)
        .fetch_optional(&state.pool)
        .await
        .ok()
        .flatten()
        .flatten();
    match cipher {
        Some(bytes) => crypto::decrypt_str(&db::post_key(&state.content_key), &bytes).unwrap_or_else(|_| String::new()),
        None => String::new(),
    }
}

// ---------- 内部辅助 ----------

/// 解析分类输入：None = 未提供；Some("") = 清空；Some(name) = 取或建分类。
async fn resolve_category_id(
    pool: &sqlx::SqlitePool,
    input: Option<&str>,
) -> Result<Option<i64>, AppError> {
    match input.map(str::trim) {
        None => Ok(None),
        Some("") => Ok(None),
        Some(name) => Ok(Some(db::category_id_by_name(pool, name).await?)),
    }
}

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

// ========== 分类管理（单分类；名称唯一，slug 稳定） ==========

#[derive(Deserialize)]
pub struct CategoryInput {
    pub name: String,
}

/// GET /api/admin/categories
pub async fn list_categories_admin(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT c.id, c.name, c.slug, COUNT(p.id) AS n, c.created_at
         FROM categories c LEFT JOIN posts p ON p.category_id = c.id
         GROUP BY c.id ORDER BY n DESC, c.name",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(serde_json::json!({
        "categories": rows.into_iter().map(|(id, name, slug, count, created_at)| serde_json::json!({
            "id": id, "name": name, "slug": slug, "count": count, "created_at": created_at,
        })).collect::<Vec<_>>(),
    })))
}

/// POST /api/admin/categories —— 创建（名称唯一；slug 自动生成且稳定）
pub async fn create_category(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<CategoryInput>,
) -> Result<impl IntoResponse, AppError> {
    let name = input.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 {
        return Err(AppError::BadRequest("分类名不能为空且不超过 64 字符".into()));
    }
    let id = db::category_id_by_name(&state.pool, &name).await?;
    Ok(Json(serde_json::json!({ "ok": true, "id": id })))
}

/// PUT /api/admin/categories/{id} —— 重命名（slug 保持不变，URL 不失效）
pub async fn rename_category(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
    Json(input): Json<CategoryInput>,
) -> Result<impl IntoResponse, AppError> {
    let name = input.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 {
        return Err(AppError::BadRequest("分类名不能为空且不超过 64 字符".into()));
    }
    let result = sqlx::query("UPDATE categories SET name = ? WHERE id = ?")
        .bind(&name)
        .bind(id)
        .execute(&state.pool)
        .await
        .map_err(|e| match &e {
            sqlx::Error::Database(db_err) if db_err.is_unique_violation() => {
                AppError::Conflict("同名分类已存在".into())
            }
            _ => AppError::Sqlx(e),
        })?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// DELETE /api/admin/categories/{id} —— 删除分类；文章保留并变为未分类（ON DELETE SET NULL）
pub async fn delete_category(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<impl IntoResponse, AppError> {
    let result = sqlx::query("DELETE FROM categories WHERE id = ?")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}
