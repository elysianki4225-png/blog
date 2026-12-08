//! 数据库连接池初始化、迁移、seed、密码哈希与 meta 存取。

use crate::{config::Config, crypto, error::AppError};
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
/// 2. 若数据库里已有管理员密码哈希，保持现状；
/// 3. 若设置了 ADMIN_PASSWORD，首次写入；
/// 4. 都没有（全新安装）：不再自动生成随机密码 —— /admin 首次进入时由前端引导，
///    可选择「不设置密码直接进入」（持续不安全提醒）或「自动生成密码」。
///    此时 meta admin_passwordless 置 "1"，登录即进入；一旦设置密码即清零。
pub async fn ensure_admin_password(pool: &SqlitePool, cfg: &Config) -> DbResult<()> {
    if let Some(reset) = &cfg.reset_admin_password {
        if reset.len() < 8 {
            return Err(AppError::BadRequest(
                "RESET_ADMIN_PASSWORD 至少需要 8 个字符".to_string(),
            ));
        }
        let hash = hash_password(reset)?;
        upsert_meta(pool, "admin_password_hash", &hash).await?;
        upsert_meta(pool, "admin_passwordless", "0").await?;
        tracing::warn!("管理员密码已按 RESET_ADMIN_PASSWORD 重置");
        return Ok(());
    }

    let existing: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = 'admin_password_hash'")
        .fetch_optional(pool)
        .await?;
    if existing.is_some() {
        // 升级而来的老库：补上 passwordless=0（明确不开放无密码）
        if get_meta(pool, "admin_passwordless").await?.is_none() {
            upsert_meta(pool, "admin_passwordless", "0").await?;
        }
        return Ok(());
    }

    match &cfg.admin_password {
        Some(pw) if pw.len() >= 8 => {
            let hash = hash_password(pw)?;
            upsert_meta(pool, "admin_password_hash", &hash).await?;
            upsert_meta(pool, "admin_passwordless", "0").await?;
            tracing::info!("管理员密码已从 ADMIN_PASSWORD 写入数据库（哈希存储）");
        }
        _ => {
            // 全新安装：保留「无密码首次进入」的通道，由前端引导选择；绝不默认弱口令进入后无感。
            if get_meta(pool, "admin_passwordless").await?.is_none() {
                upsert_meta(pool, "admin_passwordless", "1").await?;
            }
            tracing::warn!("未设置管理员密码：/admin 首次进入将可选「无密码直接进入」或「自动生成密码」");
        }
    }
    Ok(())
}

/// 无密码通道是否开启：明确置 1 且确实没有密码哈希（谁先设置密码，谁就关掉它）。
pub async fn admin_passwordless_open(pool: &SqlitePool) -> DbResult<bool> {
    let meta = get_meta(pool, "admin_passwordless").await?;
    if meta.as_deref() != Some("1") {
        return Ok(false);
    }
    let hash: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = 'admin_password_hash'")
        .fetch_optional(pool)
        .await?;
    Ok(hash.is_none())
}

/// 首次启动且没有任何文章时，写入两篇示例文章（Published）。
pub async fn seed_demo_content(pool: &SqlitePool, master_key: &[u8; crypto::KEY_LEN]) -> DbResult<()> {
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM posts")
        .fetch_one(pool)
        .await?;
    if count > 0 {
        return Ok(());
    }

    let welcome = r#"
# 欢迎

这是你的第一篇文章，写于博客首次启动时。它演示了 Markdown 的常用语法：

## Markdown 速览

- **加粗**、*斜体*、~~删除线~~、`行内代码`
- [链接](https://example.com)
- 表格、任务列表、脚注、代码块

| 特性 | 状态 |
| --- | --- |
| Markdown 渲染 | 支持 |
| 标签 | 支持 |
| RSS 订阅 | 支持 |

```bash
ps -o rss= -p $(pgrep blog-backend)
```

> 到 `/admin` 登录管理员面板，就可以删除这篇文章并开始写作了。
"#;

    let guide = r#"
# 使用指南

## 部署

部署脚本会完成：系统依赖安装 → 源码拉取 → Rust 后端编译 → systemd 守护 → Nginx 反代 → HTTPS（可选）。

## 管理后台

- 地址：`https://你的域名/admin`
- 文章管理（草稿/发布）、Markdown 实时预览、标签、浏览量统计、修改密码

## HTTPS

1. **普通域名**：脚本调用 certbot 签发 Let's Encrypt 证书（需要域名解析到本机且 80 端口可达）。
2. **Cloudflare 橙色云**：源站使用自签名证书 + 443，请把 Cloudflare SSL/TLS 模式设置为 **Full**。
3. **没有域名**：脚本可以生成 `随机前缀.<你的IP>.nip.io` 的免费域名，同样可以签发证书。
"#;

    insert_seed_post(
        pool,
        master_key,
        "welcome",
        "欢迎",
        "首次启动时自动写入的示例文章。",
        welcome,
        &["入门", "公告"],
    )
    .await?;

    insert_seed_post(
        pool,
        master_key,
        "get-started",
        "使用指南",
        "部署、HTTPS、管理员面板说明。",
        guide,
        &["部署", "指南"],
    )
    .await?;

    tracing::info!("已写入 2 篇示例文章");
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn insert_seed_post(
    pool: &SqlitePool,
    master_key: &[u8; crypto::KEY_LEN],
    slug: &str,
    title: &str,
    excerpt: &str,
    content_md: &str,
    tags: &[&str],
) -> DbResult<()> {
    let key = crypto::derive_key(master_key, b"blog-post-v1");
    let cipher = crypto::encrypt_str(&key, content_md)?;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at)
         VALUES (?, ?, ?, ?, 1, datetime('now'))",
    )
    .bind(slug)
    .bind(title)
    .bind(excerpt)
    .bind(&cipher)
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
    // FTS 索引（提交后，幂等）
    fts_insert_row(pool, post_id, title, excerpt, content_md).await;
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

/// 批量取文章分类（单分类；没有分类的文章不出现在结果里）。返回 id → (name, slug)。
pub async fn categories_of_many(
    pool: &SqlitePool,
    post_ids: &[i64],
) -> DbResult<std::collections::HashMap<i64, (String, String)>> {
    let mut map: std::collections::HashMap<i64, (String, String)> = Default::default();
    if post_ids.is_empty() {
        return Ok(map);
    }
    let placeholders = vec!["?"; post_ids.len()].join(",");
    let sql = format!(
        "SELECT p.id, c.name, c.slug FROM posts p JOIN categories c ON c.id = p.category_id WHERE p.id IN ({placeholders})"
    );
    let mut q = sqlx::query_as::<_, (i64, String, String)>(&sql);
    for id in post_ids {
        q = q.bind(*id);
    }
    for (post_id, name, slug) in q.fetch_all(pool).await? {
        map.insert(post_id, (name, slug));
    }
    Ok(map)
}

/// 进程重启自检：把残留的 running 迁移任务标记为 failed（可重新发起，已完成项幂等不重复迁移）。
pub async fn recover_interrupted_jobs(pool: &SqlitePool) {
    let _ = sqlx::query("UPDATE migration_jobs SET status = 'failed', last_error = '进程重启，任务中断；可重新发起，已完成的项不会重复迁移', updated_at = datetime('now') WHERE status = 'running'")
        .execute(pool)
        .await;
}

/// 点赞 IP 哈希 30 天后清空（保留 like_count 不受影响；fp 行继续保障幂等）。
pub async fn purge_old_ip_hashes(pool: &SqlitePool) {
    let _ = sqlx::query("UPDATE post_likes SET ip_hash = '' WHERE ip_hash != '' AND created_at < datetime('now', '-30 days')")
        .execute(pool)
        .await;
}

/// 取一篇文章的分类 (name, slug)（可能为空）。
pub async fn category_of(pool: &SqlitePool, post_id: i64) -> DbResult<Option<(String, String)>> {
    Ok(sqlx::query_as::<_, (String, String)>(
        "SELECT c.name, c.slug FROM posts p JOIN categories c ON c.id = p.category_id WHERE p.id = ?",
    )
    .bind(post_id)
    .fetch_optional(pool)
    .await?)
}

/// 按名取或建分类，返回分类 id。
pub async fn category_id_by_name(pool: &SqlitePool, name: &str) -> DbResult<i64> {
    let name = name.trim();
    let existing: Option<i64> = sqlx::query_scalar("SELECT id FROM categories WHERE name = ?")
        .bind(name)
        .fetch_optional(pool)
        .await?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let slug = slugify_category(name);
    let mut final_slug = slug.clone();
    let mut i = 2;
    while sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM categories WHERE slug = ?")
        .bind(&final_slug)
        .fetch_one(pool)
        .await?
        > 0
    {
        final_slug = format!("{slug}-{i}");
        i += 1;
    }
    let res = sqlx::query("INSERT INTO categories (name, slug) VALUES (?, ?)")
        .bind(name)
        .bind(&final_slug)
        .execute(pool)
        .await?;
    Ok(res.last_insert_rowid())
}

/// 分类 slug：ASCII 化；全是中文等情况退化为 cat-<hash>。
fn slugify_category(name: &str) -> String {
    let mut slug = String::with_capacity(name.len());
    let mut last_dash = false;
    for ch in name.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        let mut hasher: u64 = 0xcbf29ce484222325;
        for b in name.as_bytes() {
            hasher ^= *b as u64;
            hasher = hasher.wrapping_mul(0x100000001b3);
        }
        format!("cat-{:08x}", (hasher & 0xffff_ffff) as u32)
    } else {
        slug
    }
}

/// 取文章特效三元组（preset, css, js）；缺字段时返回空串。
pub async fn effects_of(pool: &SqlitePool, post_id: i64) -> DbResult<(String, String, String)> {
    Ok(sqlx::query_as::<_, (String, String, String)>(
        "SELECT COALESCE(effect_preset, ''), COALESCE(effect_css, ''), COALESCE(effect_js, '') FROM posts WHERE id = ?",
    )
    .bind(post_id)
    .fetch_optional(pool)
    .await?
    .unwrap_or_default())
}

// ---------- 正文密文 / FTS5 全文搜索 ----------

pub fn post_key(master: &[u8; crypto::KEY_LEN]) -> [u8; crypto::KEY_LEN] {
    crypto::derive_key(master, b"blog-post-v1")
}

/// 创建 FTS 虚表；SQLite 不支持 FTS5 时返回 false（不致命，搜索退化）。
pub async fn ensure_fts(pool: &SqlitePool) -> bool {
    let ok = sqlx::query("CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(post_id UNINDEXED, title, excerpt, body)")
        .execute(pool)
        .await
        .is_ok();
    if !ok {
        tracing::warn!("SQLite 未启用 FTS5：全文搜索退化为标题/摘要 LIKE 匹配");
    }
    ok
}

/// 把用户输入转成安全的 FTS MATCH 表达式（逐 token 加引号，AND 连接）。
pub fn fts_match_query(q: &str) -> String {
    q.split_whitespace()
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ")
}

async fn fts_insert_row(pool: &SqlitePool, post_id: i64, title: &str, excerpt: &str, body: &str) {
    let _ = sqlx::query("DELETE FROM posts_fts WHERE post_id = ?")
        .bind(post_id)
        .execute(pool)
        .await;
    let _ = sqlx::query("INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)")
        .bind(post_id)
        .bind(title)
        .bind(excerpt)
        .bind(body)
        .execute(pool)
        .await;
}

pub async fn fts_upsert(pool: &SqlitePool, enabled: bool, post_id: i64, title: &str, excerpt: &str, body: &str) {
    if !enabled { return; }
    fts_insert_row(pool, post_id, title, excerpt, body).await;
}

pub async fn fts_delete(pool: &SqlitePool, enabled: bool, post_id: i64) {
    if !enabled { return; }
    let _ = sqlx::query("DELETE FROM posts_fts WHERE post_id = ?")
        .bind(post_id)
        .execute(pool)
        .await;
}

/// 全文搜索，返回命中的 post id 列表（调用方再叠加 published/tag/分页条件）。
/// 单次最多返回 5001 条：超过即提示调用方退化到 LIKE（避免巨量 IN 占位符与内存）。
pub async fn fts_search(pool: &SqlitePool, enabled: bool, q: &str) -> Vec<i64> {
    if !enabled { return Vec::new(); }
    let match_q = fts_match_query(q);
    if match_q.is_empty() { return Vec::new(); }
    sqlx::query_scalar("SELECT post_id FROM posts_fts WHERE posts_fts MATCH ? LIMIT 5001")
        .bind(&match_q)
        .fetch_all(pool)
        .await
        .unwrap_or_default()
}

/// 全量重建 FTS 索引（正文从密文解密后分词）。
pub async fn rebuild_fts(pool: &SqlitePool, enabled: bool, master_key: &[u8; crypto::KEY_LEN]) -> DbResult<()> {
    if !enabled { return Ok(()); }
    let key = post_key(master_key);
    if sqlx::query("DELETE FROM posts_fts").execute(pool).await.is_err() {
        return Ok(()); // FTS 不可用
    }
    let rows: Vec<(i64, String, String, Option<Vec<u8>>)> =
        sqlx::query_as("SELECT id, title, excerpt, content_cipher FROM posts")
            .fetch_all(pool)
            .await?;
    for (id, title, excerpt, cipher) in rows {
        let body = match cipher {
            Some(bytes) => crypto::decrypt_str(&key, &bytes).unwrap_or_default(),
            None => String::new(),
        };
        fts_insert_row(pool, id, &title, &excerpt, &body).await;
    }
    Ok(())
}

/// 老库迁移：明文 content_md/content_html → AES-256-GCM 密文 BLOB，然后清空并删除明文列。
/// 幂等：列已不存在时直接返回。
pub async fn migrate_legacy_plaintext(pool: &SqlitePool, master_key: &[u8; crypto::KEY_LEN]) -> DbResult<()> {
    // 明文列还在吗？
    let probe = sqlx::query("SELECT content_md, content_html FROM posts LIMIT 1").fetch_optional(pool).await;
    if probe.is_err() {
        return Ok(()); // 已迁移（列已删除）
    }
    let key = post_key(master_key);
    let rows: Vec<(i64, String, String)> =
        sqlx::query_as("SELECT id, content_md, content_html FROM posts WHERE content_cipher IS NULL")
            .fetch_all(pool)
            .await?;
    let mut migrated = 0usize;
    for (id, md, html) in rows {
        let body = if md.trim().is_empty() { html } else { md };
        let cipher = crypto::encrypt_str(&key, &body)?;
        sqlx::query("UPDATE posts SET content_cipher = ? WHERE id = ?")
            .bind(&cipher)
            .bind(id)
            .execute(pool)
            .await?;
        migrated += 1;
    }
    if migrated > 0 {
        tracing::info!("已加密迁移 {migrated} 篇旧文章的正文");
    }
    let _ = sqlx::query("UPDATE posts SET content_md = '', content_html = ''").execute(pool).await;
    // 删除列（best-effort：SQLite < 3.35 保留空列也无害）
    for col in ["content_md", "content_html"] {
        if let Err(e) = sqlx::query(&format!("ALTER TABLE posts DROP COLUMN {col}")).execute(pool).await {
            tracing::warn!("删除列 {col} 失败（SQLite 版本过旧？）：{e}");
        }
    }
    Ok(())
}
