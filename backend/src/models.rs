//! API 的数据模型（serde 序列化直接对外输出 JSON）。

use serde::{Deserialize, Serialize};

/// 文章摘要（列表用，不带正文）。
#[derive(Serialize, Clone)]
pub struct PostSummary {
    pub id: i64,
    pub slug: String,
    pub title: String,
    pub excerpt: String,
    pub tags: Vec<String>,
    pub published: bool,
    pub view_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub published_at: Option<String>,
}

/// 文章完整内容（详情用）。
#[derive(Serialize)]
pub struct PostFull {
    #[serde(flatten)]
    pub summary: PostSummary,
    pub content_md: String,
    pub content_html: String,
}

/// GET /api/posts 响应。
#[derive(Serialize)]
pub struct PostListResponse {
    pub posts: Vec<PostSummary>,
    pub total: i64,
    pub page: i64,
    pub per_page: i64,
}

/// 列表查询参数。
#[derive(Deserialize)]
pub struct ListParams {
    pub q: Option<String>,
    pub tag: Option<String>,
    pub page: Option<i64>,
}

/// 创建 / 更新文章请求体。
#[derive(Deserialize)]
pub struct PostInput {
    /// 留空则创建时自动从标题生成（失败则退回 post-<时间戳>）。
    pub slug: Option<String>,
    pub title: String,
    #[serde(default)]
    pub excerpt: String,
    #[serde(default)]
    pub content_md: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub published: bool,
}

/// 登录请求体。
#[derive(Deserialize)]
pub struct LoginInput {
    pub password: String,
}

/// 修改密码请求体。
#[derive(Deserialize)]
pub struct PasswordInput {
    pub current: String,
    pub next: String,
}

/// Markdown 预览请求体。
#[derive(Deserialize)]
pub struct PreviewInput {
    pub content_md: String,
}

/// 管理端统计。
#[derive(Serialize)]
pub struct AdminStats {
    pub total_posts: i64,
    pub published: i64,
    pub drafts: i64,
    pub total_views: i64,
    pub tag_count: i64,
    pub recent: Vec<PostSummary>,
}

/// 管理端文章列表分页参数。
#[derive(Deserialize)]
pub struct AdminListParams {
    pub q: Option<String>,
    pub page: Option<i64>,
    pub per_page: Option<i64>,
    /// published | draft | 其它/all = 全部
    pub status: Option<String>,
}

