//! 博客后端入口：配置 → 数据库迁移 → 路由 → 静态托管。
//!
//! 目录约定（deploy 脚本与本地开发一致）：
//!   STATIC_DIR/
//!     blog/    博客前台（/ 与各文章页）
//!     admin/   管理员面板（/admin）
//!     shared/  两端共享的 CSS token 与 JS

mod config;
mod crypto;
mod db;
mod domain;
mod effects;
mod error;
mod markdown;
mod models;
mod modules;
mod proxy;
mod settings;
mod xray;
mod state;
mod storage;

use axum::{routing::{get, post, put, delete}, Router};
use config::Config;
use state::{AppState, LoginLimiter};
use std::{net::SocketAddr, path::PathBuf, sync::{Arc, Mutex}};
use tower_http::{compression::CompressionLayer, services::ServeDir, trace::TraceLayer};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=info".into()),
        )
        .init();

    let cfg = Config::from_env();
    let static_root = PathBuf::from(&cfg.static_dir);
    let blog_dir = static_root.join("blog");
    let admin_dir = static_root.join("admin");
    let shared_dir = static_root.join("shared");
    for (name, dir) in [("blog", &blog_dir), ("admin", &admin_dir), ("shared", &shared_dir)] {
        if !dir.is_dir() {
            tracing::warn!("静态目录缺失: {} ({}) — 对应页面将 404", name, dir.display());
        }
    }

    let pool = db::connect_and_migrate(&cfg).await?;
    db::ensure_admin_password(&pool, &cfg).await?;

    // 内容加密主密钥（固定、服务器驻留）
    let secret_path = crypto::default_secret_path(&cfg.upload_dir);
    let master_key = crypto::load_or_create_key(&secret_path)?;

    // 站点缺省设置（meta）与 FTS5 虚表
    settings::ensure_site_defaults(&pool, &cfg).await?;
    let fts_ok = db::ensure_fts(&pool).await && cfg.fts_enabled;

    // 老库迁移：明文正文 → 密文 BLOB（幂等）
    db::migrate_legacy_plaintext(&pool, &master_key).await?;
    // FTS 与正文不一致时自愈
    let fts_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts_fts").fetch_one(&pool).await.unwrap_or(0);
    let post_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts").fetch_one(&pool).await.unwrap_or(0);
    if fts_ok && fts_count != post_count {
        db::rebuild_fts(&pool, true, &master_key).await?;
    }

    db::seed_demo_content(&pool, &master_key).await?;
    // 点赞 IP 哈希保留期：30 天后清空（计数与 fp 幂等不受影响）
    db::purge_old_ip_hashes(&pool).await;
    // 进程重启：残留的迁移任务标记为中断（释放「一次一个」的锁）
    db::recover_interrupted_jobs(&pool).await;
    // TG 缓存裁剪到上限（默认 = 自动检测磁盘总量/20，16MB–1GB；BLOG_CACHE_MAX_MB 可强制指定）
    crate::storage::evict_cache_to_cap(&cfg);

    // WebAuthn（安全密钥登录）：由 PUBLIC_BASE_URL 的域名构造；不可用时优雅降级
    let webauthn = modules::admin::passkey::build_webauthn(&cfg.public_base_url);
    if webauthn.is_none() {
        tracing::warn!("安全密钥未启用：PUBLIC_BASE_URL 不包含可用于 WebAuthn 的域名（当前为 {}）", cfg.public_base_url);
    }

    let cfg = Arc::new(cfg);
    let state = AppState {
        pool,
        cfg: Arc::clone(&cfg),
        login_limiter: Arc::new(Mutex::new(LoginLimiter::default())),
        content_key: master_key,
        webauthn,
        passkeys: Arc::new(Mutex::new(modules::admin::passkey::ChallengeStore::default())),
    };

    let bind: SocketAddr = cfg.bind;

    let api = Router::new()
        // 公开
        .route("/api/health", get(modules::meta::health))
        .route("/api/posts", get(modules::posts::list_posts))
        .route("/api/posts/{slug}", get(modules::posts::get_post))
        .route("/api/posts/{slug}/view", post(modules::posts::view_post))
        .route("/api/tags", get(modules::meta::list_tags))
        .route("/api/stats", get(modules::meta::public_stats))
        .route("/api/posts/{slug}/like", get(modules::likes::get_like).post(modules::likes::toggle_like))
        .route("/api/categories", get(modules::meta::list_categories))
        .route("/api/archive", get(modules::meta::archive))
        .route("/rss.xml", get(modules::posts::rss))
        // 管理端会话
        .route("/api/admin/login", post(modules::admin::login))
        .route("/api/admin/logout", post(modules::admin::logout))
        .route("/api/admin/me", get(modules::admin::me))
        .route("/api/admin/first-run", get(modules::admin::first_run))
        .route("/api/admin/setup-first", post(modules::admin::setup_first))
        // 安全密钥（WebAuthn）：注册需会话；登录公开；管理需会话
        .route("/api/admin/passkeys", get(modules::admin::passkey::list_passkeys))
        .route("/api/admin/passkeys/register/start", post(modules::admin::passkey::register_start))
        .route("/api/admin/passkeys/register/finish", post(modules::admin::passkey::register_finish))
        .route("/api/admin/passkeys/login/start", post(modules::admin::passkey::login_start))
        .route("/api/admin/passkeys/login/finish", post(modules::admin::passkey::login_finish))
        .route("/api/admin/passkeys/{credential_id}", delete(modules::admin::passkey::delete_passkey))
        // 管理端文章
        .route("/api/admin/posts", get(modules::admin::list_all_posts).post(modules::admin::create_post))
        .route("/api/admin/posts/{id}", get(modules::admin::get_post_admin).put(modules::admin::update_post).delete(modules::admin::delete_post))
        .route("/api/admin/posts/{id}/toggle-publish", post(modules::admin::toggle_publish))
        .route("/api/admin/preview", post(modules::admin::preview))
        .route("/api/admin/stats", get(modules::admin::stats))
        .route("/api/admin/categories", get(modules::admin::list_categories_admin).post(modules::admin::create_category))
        .route("/api/admin/categories/{id}", axum::routing::put(modules::admin::rename_category).delete(modules::admin::delete_category))
        .route("/api/admin/password", post(modules::admin::change_password))
        // 设置 / 存储 / 域名
        .route("/api/admin/settings", get(modules::settings::admin_settings_get).put(modules::settings::admin_settings_put))
        .route("/api/admin/settings/test-telegram", post(modules::settings::test_telegram))
        .route("/api/admin/tg-proxy", get(modules::xray::tg_proxy_get).put(modules::xray::tg_proxy_put).delete(modules::xray::tg_proxy_delete))
        .route("/api/admin/tg-proxy/probe", post(modules::xray::tg_proxy_probe))
        .route("/api/admin/xray/install", post(modules::xray::xray_install))
        .route("/api/admin/xray/uninstall", post(modules::xray::xray_uninstall))
        .route("/api/admin/storage/stats", get(modules::migrate::storage_stats))
        .route("/api/admin/storage/jobs", get(modules::migrate::list_jobs))
        .route("/api/admin/storage/preflight", post(modules::migrate::preflight))
        .route("/api/admin/storage/migrate", post(modules::migrate::start_migrate))
        .route("/api/admin/storage/jobs/{id}/cancel", post(modules::migrate::cancel_job))
        .route("/api/admin/uploads", post(modules::uploads::upload))
        .route("/api/admin/domain", get(modules::domain::domain_get).put(modules::domain::domain_put))
        .route("/api/admin/domain/preview", post(modules::domain::domain_preview))
        .route("/api/admin/domain/apply", post(modules::domain::domain_apply))
        // 公共媒体（解密流式返回）
        .route("/api/media/{name}", get(modules::uploads::media_get))
        .with_state(state);

    let app = Router::new()
        .merge(api)
        // /admin → 管理员面板（目录里自带 index.html，自动 301 到 /admin/）
        .nest_service("/admin", ServeDir::new(&admin_dir).append_index_html_on_directories(true))
        .nest_service("/shared", ServeDir::new(&shared_dir))
        // 其余路径全部落到博客前台（/ → blog/index.html，/post.html?slug=… 等）
        .fallback_service(ServeDir::new(&blog_dir).append_index_html_on_directories(true))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind(bind).await?;
    tracing::info!("博客后端启动，监听 http://{bind}");
    axum::serve(listener, app).await?;
    Ok(())
}
