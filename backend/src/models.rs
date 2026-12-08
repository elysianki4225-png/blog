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
    #[serde(default)]
    pub like_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub published_at: Option<String>,
    /// 文章所属分类名（单分类；可能为空）。
    #[serde(default)]
    pub category: Option<String>,
    /// 分类 slug（拼 URL 用）。
    #[serde(default)]
    pub category_slug: Option<String>,
}

/// 文章完整内容（详情用）。
#[derive(Serialize)]
pub struct PostFull {
    #[serde(flatten)]
    pub summary: PostSummary,
    pub content_md: String,
    pub content_html: String,
    /// 特效：预设 key（空 = 未启用）；自定义 CSS（已加 .post-scope 前缀）；自定义 JS（iframe 沙箱执行）。
    pub effect_preset: String,
    pub effect_css: String,
    pub effect_js: String,
}

/// GET /api/posts 响应。
#[derive(Serialize)]
pub struct PostListResponse {
    pub posts: Vec<PostSummary>,
    pub total: i64,
    /// 兼容旧前端的页码（keyset 模式下恒为 1，使用 next_cursor 翻页）。
    pub page: i64,
    pub per_page: i64,
    /// 下一页游标（keyset）；为空表示到底。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// 列表查询参数。
#[derive(Deserialize)]
pub struct ListParams {
    pub q: Option<String>,
    pub tag: Option<String>,
    pub page: Option<i64>,
    /// latest（默认）| oldest | hot
    pub sort: Option<String>,
    /// keyset 游标（不透明字符串），与 page 二选一；有 cursor 时忽略 page。
    pub cursor: Option<String>,
    /// 分类 slug 过滤
    pub category: Option<String>,
    /// 按月归档过滤：YYYY-MM
    pub month: Option<String>,
    /// 每页条数（默认 9，最大 30）
    pub per_page: Option<i64>,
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
    /// 分类名（留空 = 不设置分类；不存在则自动按名创建）。
    #[serde(default)]
    pub category: Option<String>,
    /// 特效预设 key：空/none = 不启用；见 effects::PRESETS。
    #[serde(default)]
    pub effect_preset: Option<String>,
    /// 自定义 CSS（服务端校验 + .post-scope 前缀化后入库）。
    #[serde(default)]
    pub effect_css: Option<String>,
    /// 自定义 JS（iframe sandbox=allow-scripts + CSP default-src 'none' 中执行）。
    #[serde(default)]
    pub effect_js: Option<String>,
}

/// 登录请求体。
#[derive(Deserialize)]
pub struct LoginInput {
    /// 无密码首次进入通道开启时可以为空（serde 兜底缺省字段）
    #[serde(default)]
    pub password: String,
}

/// 修改密码请求体。
#[derive(Deserialize)]
pub struct PasswordInput {
    pub current: String,
    pub next: String,
}

/// 首次进入 /admin 的引导选择体。
/// mode: open（不设密码直接进）| generate（自动生成一枚，接口只返回这一次）| set（手动设置）
#[derive(Deserialize)]
pub struct SetupFirstInput {
    pub mode: String,
    #[serde(default)]
    pub password: Option<String>,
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
    pub total_likes: i64,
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

