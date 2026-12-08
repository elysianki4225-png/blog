//! 管理端 API：会话 / 文章 / 分类 / 统计 / 改密 / 安全密钥（按领域拆分子模块）。

pub mod categories;
pub mod password;
pub mod passkey;
pub mod posts;
pub mod session;
pub mod stats;

pub(crate) mod helpers;

pub use categories::{create_category, delete_category, list_categories_admin, rename_category};
pub use password::change_password;
pub use posts::{
    create_post, delete_post, get_post_admin, list_all_posts, preview, toggle_publish, update_post,
};
pub use session::{first_run, login, logout, me, setup_first};
pub use stats::stats;
