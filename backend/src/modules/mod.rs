//! 业务模块：公开 API（posts/tags/archive/categories）、管理端 API（文章/分类/统计/密码）、点赞、存储迁移、设置/域名。

pub mod admin;
pub mod auth;
pub mod common;
pub mod likes;
pub mod meta;
pub mod migrate;
pub mod posts;
pub mod settings;
