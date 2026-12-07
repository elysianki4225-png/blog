//! 路由间共享的数据库行 → 模型转换。

use crate::{db, error::AppError, models::PostSummary};
use sqlx::FromRow;

#[derive(FromRow)]
pub struct PostRow {
    pub id: i64,
    pub slug: String,
    pub title: String,
    pub excerpt: String,
    pub content_md: String,
    pub content_html: String,
    pub published: i64,
    pub view_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub published_at: Option<String>,
}

impl PostRow {
    pub fn into_summary(self, tags: Vec<String>) -> PostSummary {
        PostSummary {
            id: self.id,
            slug: self.slug,
            title: self.title,
            excerpt: self.excerpt,
            tags,
            published: self.published != 0,
            view_count: self.view_count,
            created_at: self.created_at,
            updated_at: self.updated_at,
            published_at: self.published_at,
        }
    }
}

/// 把一组行连同标签映射成摘要列表（一次批量标签查询）。
pub async fn rows_to_summaries(
    pool: &sqlx::SqlitePool,
    rows: Vec<PostRow>,
) -> Result<Vec<PostSummary>, AppError> {
    let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
    let mut tag_map = db::tags_of_many(pool, &ids).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let tags = tag_map.remove(&r.id).unwrap_or_default();
            r.into_summary(tags)
        })
        .collect())
}
