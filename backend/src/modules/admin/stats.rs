//! 管理端 API（按领域拆分；详见 mod.rs 的 re-export）。

//! 管理端统计（仪表盘）。

use crate::{
    error::AppError,
    models::AdminStats,
    state::AppState,
};
use axum::{extract::State, Json};

use super::super::auth::AdminSession;
use super::super::common::{rows_to_summaries, PostRow, COLS};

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

