//! 路由间共享的数据库行 → 模型转换。

use crate::{db, error::AppError, models::PostSummary};
use sqlx::FromRow;

/// 文章列表查询共用列（含 like_count；FTS 不在此处）。
pub(crate) const COLS: &str = "p.id, p.slug, p.title, p.excerpt, p.published, p.view_count, p.like_count, p.created_at, p.updated_at, p.published_at";
pub(crate) const PER_PAGE: i64 = 9;

#[derive(FromRow)]
pub struct PostRow {
    pub id: i64,
    pub slug: String,
    pub title: String,
    pub excerpt: String,
    pub published: i64,
    pub view_count: i64,
    pub like_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub published_at: Option<String>,
}

impl PostRow {
    pub fn into_summary(self, tags: Vec<String>, category: Option<(String, String)>) -> PostSummary {
        PostSummary {
            id: self.id,
            slug: self.slug,
            title: self.title,
            excerpt: self.excerpt,
            tags,
            published: self.published != 0,
            view_count: self.view_count,
            like_count: self.like_count,
            created_at: self.created_at,
            updated_at: self.updated_at,
            published_at: self.published_at,
            category: category.as_ref().map(|(name, _)| name.clone()),
            category_slug: category.map(|(_, slug)| slug),
        }
    }
}

/// 把一组行连同标签/分类映射成摘要列表（批量查询，无 N+1）。
pub async fn rows_to_summaries(
    pool: &sqlx::SqlitePool,
    rows: Vec<PostRow>,
) -> Result<Vec<PostSummary>, AppError> {
    let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
    let mut tag_map = db::tags_of_many(pool, &ids).await?;
    let mut cat_map = db::categories_of_many(pool, &ids).await.unwrap_or_default();
    Ok(rows
        .into_iter()
        .map(|r| {
            let tags = tag_map.remove(&r.id).unwrap_or_default();
            let category = cat_map.remove(&r.id);
            r.into_summary(tags, category)
        })
        .collect())
}
