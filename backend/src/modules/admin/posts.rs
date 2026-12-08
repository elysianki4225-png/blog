//! 管理端 API（按领域拆分；详见 mod.rs 的 re-export）。

//! 文章 CRUD / 发布切换 / Markdown 预览。

use crate::{
    crypto, db, effects,
    error::AppError,
    markdown::render_markdown,
    models::{AdminListParams, PostInput, PreviewInput},
    state::AppState,
    storage,
};
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde_json::json;

use super::super::auth::AdminSession;
use super::super::common::{rows_to_summaries, PostRow, COLS};
use super::helpers::{map_slug_conflict, normalize_tags, resolve_category_id, resolve_slug, sync_tags, validate_slug};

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

// （内部辅助：resolve_category_id 等见 super::helpers）
