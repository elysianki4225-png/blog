//! 公开元数据 API：健康检查 / 标签列表 / 按月归档 / 分类列表。

use crate::{
    error::AppError,
    settings,
    state::AppState,
};
use axum::{
    extract::State,
    response::IntoResponse,
    Json,
};

/// GET /api/health
pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    let loaded = settings::load(&state.pool, &state.cfg).await;
    let (site_name, accent, socials, profile) = loaded
        .map(|s| (
            s.site_name,
            s.accent,
            s.socials,
            (s.profile_name, s.profile_bio, s.profile_avatar_url),
        ))
        .unwrap_or_else(|_| (
            state.cfg.site_name.clone(),
            crate::settings::DEFAULT_ACCENT.to_string(),
            Default::default(),
            (String::new(), String::new(), String::new()),
        ));
    let (profile_name, profile_bio, profile_avatar_url) = profile;
    Json(serde_json::json!({
        "status": "ok",
        "service": "blog-backend",
        "version": env!("CARGO_PKG_VERSION"),
        "site_name": site_name,
        "accent": accent,
        "socials": socials,
        "profile": {
            "name": profile_name,
            "bio": profile_bio,
            "avatar_url": profile_avatar_url,
        },
    }))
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

/// GET /api/archive —— 按月归档（升序的年月 + 篇数）
pub async fn archive(State(state): State<AppState>) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(Option<String>, i64)> = sqlx::query_as(
        "SELECT substr(published_at, 1, 7) AS m, COUNT(*) AS n FROM posts WHERE published = 1 AND published_at IS NOT NULL GROUP BY m ORDER BY m DESC",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(serde_json::json!({
        "months": rows.into_iter().filter_map(|(m, n)| m.map(|month| serde_json::json!({ "month": month, "count": n }))).collect::<Vec<_>>(),
    })))
}

/// GET /api/categories —— 公开分类列表（带文章数）
pub async fn list_categories(State(state): State<AppState>) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT c.name, c.slug, COUNT(p.id) AS n FROM categories c LEFT JOIN posts p ON p.category_id = c.id AND p.published = 1 GROUP BY c.id ORDER BY n DESC, c.name",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(serde_json::json!({
        "categories": rows.into_iter().map(|(name, slug, count)| serde_json::json!({ "name": name, "slug": slug, "count": count })).collect::<Vec<_>>(),
    })))
}

/// GET /api/stats —— 抽屉统计：文章 / 标签 / 分类总数（公开，仅计数）
pub async fn public_stats(State(state): State<AppState>) -> Result<Json<serde_json::Value>, AppError> {
    let posts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts WHERE published = 1")
        .fetch_one(&state.pool)
        .await?;
    let tags: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT t.id) FROM tags t
         JOIN post_tags pt ON pt.tag_id = t.id
         JOIN posts p ON p.id = pt.post_id AND p.published = 1")
        .fetch_one(&state.pool)
        .await?;
    let categories: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories")
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(serde_json::json!({ "posts": posts, "tags": tags, "categories": categories })))
}
