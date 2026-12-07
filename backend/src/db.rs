//! 数据库连接池初始化、迁移、seed、密码哈希与 meta 存取。

use crate::{config::Config, error::AppError, markdown::render_markdown};
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    SqlitePool,
};
use std::str::FromStr;

pub type DbResult<T> = Result<T, AppError>;

pub fn hash_password(password: &str) -> Result<String, AppError> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| AppError::internal(format!("hash password: {e}")))
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|parsed| {
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .is_ok()
        })
        .unwrap_or(false)
}

/// 初始化连接池并执行迁移。
pub async fn connect_and_migrate(cfg: &Config) -> Result<SqlitePool, AppError> {
    let options = SqliteConnectOptions::from_str(&cfg.database_url)
        .map_err(|e| AppError::internal(format!("invalid DATABASE_URL: {e}")))?
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .busy_timeout(std::time::Duration::from_secs(5));

    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await?;

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .map_err(|e| AppError::internal(format!("migration failed: {e}")))?;

    Ok(pool)
}

/// 首次启动时处理管理员密码：
/// 1. 若设置了 RESET_ADMIN_PASSWORD，强制重置；
/// 2. 若数据库里没有管理员：优先用 ADMIN_PASSWORD，否则生成随机密码并打印到日志。
pub async fn ensure_admin_password(pool: &SqlitePool, cfg: &Config) -> DbResult<()> {
    if let Some(reset) = &cfg.reset_admin_password {
        if reset.len() < 8 {
            return Err(AppError::BadRequest(
                "RESET_ADMIN_PASSWORD 至少需要 8 个字符".to_string(),
            ));
        }
        let hash = hash_password(reset)?;
        upsert_meta(pool, "admin_password_hash", &hash).await?;
        tracing::warn!("管理员密码已按 RESET_ADMIN_PASSWORD 重置");
        return Ok(());
    }

    let existing: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = 'admin_password_hash'")
        .fetch_optional(pool)
        .await?;
    if existing.is_some() {
        return Ok(());
    }

    match &cfg.admin_password {
        Some(pw) if pw.len() >= 8 => {
            let hash = hash_password(pw)?;
            upsert_meta(pool, "admin_password_hash", &hash).await?;
            tracing::info!("管理员密码已从 ADMIN_PASSWORD 写入数据库（哈希存储）");
        }
        _ => {
            // 兜底：生成随机密码并打印到 journald，避免默认弱口令。
            let token: String = (0..20)
                .map(|_| {
                    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";
                    ALPHABET[(rand::random::<u8>() as usize) % ALPHABET.len()] as char
                })
                .collect();
            let hash = hash_password(&token)?;
            upsert_meta(pool, "admin_password_hash", &hash).await?;
            tracing::warn!(
                "未提供 ADMIN_PASSWORD，已生成随机管理员密码：{token}  （请立即登录 /admin 修改；此密码只出现在这一次日志里）"
            );
        }
    }
    Ok(())
}

/// 首次启动且没有任何文章时，写入两篇示例文章（Published）。
pub async fn seed_demo_content(pool: &SqlitePool) -> DbResult<()> {
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts")
        .fetch_one(pool)
        .await?;
    if count > 0 {
        return Ok(());
    }

    let welcome = r#"
# 👋 欢迎来到霓光博客

这是你的第一篇文章，由博客系统在**首次启动时自动写入**。它演示了 Markdown 支持的常用语法：

## 你可以用 Markdown 做的事

- **加粗**、*斜体*、~~删除线~~、`行内代码`
- [链接](https://example.com)
- 表格、任务列表、脚注、代码块

| 特性 | 状态 |
| --- | --- |
| Markdown 渲染 | ✅ |
| 标签 | ✅ |
| RSS 订阅 | ✅ |

```bash
curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh | sudo bash
```

> 到 `/admin` 登录管理员面板，就可以删除这篇文章并开始写作了。
"#;

    let guide = r#"
# 🛠️ 霓光博客使用指南

## 部署

部署脚本会自动完成：系统依赖安装 → 源码拉取 → Rust 后端编译 → systemd 守护 → Nginx 反代 → HTTPS（可选）。

## 管理后台

- 地址：`https://你的域名/admin`
- 支持：文章管理（草稿/发布）、Markdown 实时预览、标签、浏览量统计、修改密码

## 关于 HTTPS

1. **普通域名**：脚本自动调用 certbot 签发 Let's Encrypt 证书（需要域名解析到本机且 80 端口可达）。
2. **套了 Cloudflare 橙色云**：源站使用自签名证书 + 443，请把 Cloudflare SSL/TLS 模式设置为 **Full** 或 **Flexible**。
3. **没有域名**：脚本可以帮你生成 `随机前缀.<你的IP>.nip.io` 的免费域名，同样能签到受信证书。
"#;

    insert_seed_post(
        pool,
        "welcome-to-nebula",
        "👋 欢迎来到霓光博客",
        "博客系统首次启动时自动写入的示例文章。",
        welcome,
        &["入门", "公告"],
    )
    .await?;

    insert_seed_post(
        pool,
        "blog-getting-started",
        "🛠️ 霓光博客使用指南",
        "部署、HTTPS、管理员面板的完整说明。",
        guide,
        &["部署", "指南"],
    )
    .await?;

    tracing::info!("已写入 2 篇示例文章");
    Ok(())
}

async fn insert_seed_post(
    pool: &SqlitePool,
    slug: &str,
    title: &str,
    excerpt: &str,
    content_md: &str,
    tags: &[&str],
) -> DbResult<()> {
    let content_html = render_markdown(content_md);
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO posts (slug, title, excerpt, content_md, content_html, published, published_at)
         VALUES (?, ?, ?, ?, ?, 1, datetime('now'))",
    )
    .bind(slug)
    .bind(title)
    .bind(excerpt)
    .bind(content_md)
    .bind(&content_html)
    .execute(&mut *tx)
    .await?;

    let post_id: i64 = sqlx::query_scalar("SELECT id FROM posts WHERE slug = ?")
        .bind(slug)
        .fetch_one(&mut *tx)
        .await?;

    for tag in tags {
        sqlx::query("INSERT OR IGNORE INTO tags (name) VALUES (?)")
            .bind(tag)
            .execute(&mut *tx)
            .await?;
        let tag_id: i64 = sqlx::query_scalar("SELECT id FROM tags WHERE name = ?")
            .bind(tag)
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)")
            .bind(post_id)
            .bind(tag_id)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;
    Ok(())
}

async fn upsert_meta(pool: &SqlitePool, key: &str, value: &str) -> DbResult<()> {
    sqlx::query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key)
        .bind(value)
        .execute(pool)
        .await?;
    Ok(())
}

/// 读取 meta；不存在返回 None。
pub async fn get_meta(pool: &SqlitePool, key: &str) -> DbResult<Option<String>> {
    let v: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await?;
    Ok(v)
}

// ---------- 文章读取辅助 ----------

/// 取一篇文章的标签名列表。
pub async fn tags_of(pool: &SqlitePool, post_id: i64) -> DbResult<Vec<String>> {
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT t.name FROM tags t
         JOIN post_tags pt ON pt.tag_id = t.id
         WHERE pt.post_id = ? ORDER BY t.name",
    )
    .bind(post_id)
    .fetch_all(pool)
    .await?;
    Ok(names)
}

/// 批量取标签（避免列表页 N+1 查询）。
pub async fn tags_of_many(
    pool: &SqlitePool,
    post_ids: &[i64],
) -> DbResult<std::collections::HashMap<i64, Vec<String>>> {
    let mut map: std::collections::HashMap<i64, Vec<String>> = Default::default();
    if post_ids.is_empty() {
        return Ok(map);
    }
    let placeholders = vec!["?"; post_ids.len()].join(",");
    let sql = format!(
        "SELECT pt.post_id, t.name FROM post_tags pt
         JOIN tags t ON t.id = pt.tag_id
         WHERE pt.post_id IN ({placeholders})
         ORDER BY t.name"
    );
    let mut q = sqlx::query_as::<_, (i64, String)>(&sql);
    for id in post_ids {
        q = q.bind(*id);
    }
    for (post_id, name) in q.fetch_all(pool).await? {
        map.entry(post_id).or_default().push(name);
    }
    Ok(map)
}
