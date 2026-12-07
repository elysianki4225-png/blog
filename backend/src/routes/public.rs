//! 公开 API：文章列表 / 详情 / 标签 / 浏览量 + 健康检查 + RSS。

use crate::{
    db,
    error::AppError,
    models::{ListParams, PostFull, PostListResponse},
    state::AppState,
};
use axum::{
    extract::{Path, Query, State},
    http::header,
    response::IntoResponse,
    Json,
};

use super::common::{rows_to_summaries, PostRow};

const PER_PAGE: i64 = 9;
const COLS: &str = "p.id, p.slug, p.title, p.excerpt, p.content_md, p.content_html, p.published, p.view_count, p.created_at, p.updated_at, p.published_at";

/// GET /api/health
pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "service": "blog-backend",
        "version": env!("CARGO_PKG_VERSION"),
        "site_name": state.cfg.site_name,
    }))
}

/// GET /api/posts?q=&tag=&page=1
pub async fn list_posts(
    State(state): State<AppState>,
    Query(params): Query<ListParams>,
) -> Result<Json<PostListResponse>, AppError> {
    let page = params.page.unwrap_or(1).clamp(1, 10_000);
    let offset = (page - 1) * PER_PAGE;

    // 动态拼装 WHERE（全部走参数绑定，无注入风险）
    let mut wheres = vec!["p.published = 1".to_string()];
    let mut binds: Vec<String> = Vec::new();
    if let Some(q) = params.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        wheres.push("(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%' OR p.content_md LIKE '%' || ? || '%')".to_string());
        binds.push(q.to_string());
        binds.push(q.to_string());
        binds.push(q.to_string());
    }
    if let Some(tag) = params.tag.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        wheres.push(
            "EXISTS (SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id = p.id AND t.name = ?)".to_string(),
        );
        binds.push(tag.to_string());
    }
    let where_sql = wheres.join(" AND ");

    // 总数
    let count_sql = format!("SELECT COUNT(*) FROM posts p WHERE {where_sql}");
    let mut q = sqlx::query_scalar::<_, i64>(&count_sql);
    for b in &binds {
        q = q.bind(b);
    }
    let total: i64 = q.fetch_one(&state.pool).await?;

    // 分页数据
    let list_sql = format!(
        "SELECT {COLS} FROM posts p WHERE {where_sql} ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.id DESC LIMIT ? OFFSET ?"
    );
    let mut q = sqlx::query_as::<_, PostRow>(&list_sql);
    for b in &binds {
        q = q.bind(b);
    }
    let rows = q.bind(PER_PAGE).bind(offset).fetch_all(&state.pool).await?;

    Ok(Json(PostListResponse {
        posts: rows_to_summaries(&state.pool, rows).await?,
        total,
        page,
        per_page: PER_PAGE,
    }))
}

/// GET /api/posts/{slug}
pub async fn get_post(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Json<PostFull>, AppError> {
    let sql = format!("SELECT {COLS} FROM posts p WHERE p.slug = ? AND p.published = 1");
    let row: Option<PostRow> = sqlx::query_as::<_, PostRow>(&sql)
        .bind(&slug)
        .fetch_optional(&state.pool)
        .await?;
    let row = row.ok_or(AppError::NotFound)?;
    let tags = db::tags_of(&state.pool, row.id).await?;
    let (content_md, content_html) = (row.content_md.clone(), row.content_html.clone());
    let summary = row.into_summary(tags);
    Ok(Json(PostFull {
        summary,
        content_md,
        content_html,
    }))
}

/// POST /api/posts/{slug}/view —— 浏览量 +1（仅统计已发布文章）
pub async fn view_post(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    let result = sqlx::query("UPDATE posts SET view_count = view_count + 1 WHERE slug = ? AND published = 1")
        .bind(&slug)
        .execute(&state.pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// GET /api/tags —— 标签 + 文章数
pub async fn list_tags(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, AppError> {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT t.name, COUNT(pt.post_id) AS n
         FROM tags t JOIN post_tags pt ON pt.tag_id = t.id
         JOIN posts p ON p.id = pt.post_id AND p.published = 1
         GROUP BY t.id ORDER BY n DESC, t.name",
    )
    .fetch_all(&state.pool)
    .await?;
    let tags: Vec<_> = rows
        .into_iter()
        .map(|(name, count)| serde_json::json!({ "name": name, "count": count }))
        .collect();
    Ok(Json(serde_json::json!({ "tags": tags })))
}

/// GET /rss.xml
pub async fn rss(State(state): State<AppState>) -> Result<impl IntoResponse, AppError> {
    let sql = format!(
        "SELECT {COLS} FROM posts p WHERE p.published = 1 ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.id DESC LIMIT 20"
    );
    let rows = sqlx::query_as::<_, PostRow>(&sql)
        .fetch_all(&state.pool)
        .await?;
    let posts = rows_to_summaries(&state.pool, rows).await?;
    let base = &state.cfg.public_base_url;
    let site_name = &state.cfg.site_name;

    let mut items = String::new();
    for p in &posts {
        items.push_str(&format!(
            "<item><title>{title}</title><link>{base}/post.html?slug={slug}</link><guid isPermaLink=\"true\">{base}/post.html?slug={slug}</guid><pubDate>{date}</pubDate><description>{excerpt}</description></item>\n",
            title = xml_escape(&p.title),
            slug = xml_escape(&p.slug),
            date = xml_escape(p.published_at.as_deref().unwrap_or(&p.created_at)),
            excerpt = xml_escape(&p.excerpt),
        ));
    }

    let body = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>{site_name}</title>
<link>{base}</link>
<description>自托管博客</description>
{items}</channel></rss>"#,
        site_name = xml_escape(site_name),
        base = xml_escape(base),
        items = items,
    );

    Ok((
        [(header::CONTENT_TYPE, "application/rss+xml; charset=utf-8")],
        body,
    ))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
