//! 管理端 API（按领域拆分；详见 mod.rs 的 re-export）。

//! 管理端共用助手：slug / 标签 / 分类解析、错误映射。

use crate::{
    db,
    error::AppError,
};

pub(super) async fn resolve_category_id(
    pool: &sqlx::SqlitePool,
    input: Option<&str>,
) -> Result<Option<i64>, AppError> {
    match input.map(str::trim) {
        None => Ok(None),
        Some("") => Ok(None),
        Some(name) => Ok(Some(db::category_id_by_name(pool, name).await?)),
    }
}

pub(super) fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tags.into_iter()
        .map(|t| t.trim().trim_start_matches('#').trim().to_string())
        .filter(|t| !t.is_empty() && t.chars().count() <= 32)
        .filter(|t| seen.insert(t.clone()))
        .take(10)
        .collect()
}

pub(super) fn validate_slug(slug: &str) -> Result<&str, AppError> {
    let ok = !slug.is_empty()
        && slug.len() <= 128
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.contains("--");
    if ok {
        Ok(slug)
    } else {
        Err(AppError::BadRequest(
            "slug 只能包含小写字母、数字和单个连字符（不以连字符开头/结尾）".to_string(),
        ))
    }
}

pub(super) fn resolve_slug(provided: Option<&str>, title: &str) -> Result<String, AppError> {
    if let Some(s) = provided.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(validate_slug(s)?.to_string());
    }
    // 从标题生成：保留 ASCII 小写字母数字，其余折叠成连字符
    let mut slug = String::with_capacity(title.len());
    let mut last_dash = true; // 防止开头出现连字符
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Ok(format!("post-{ts}"))
    } else {
        Ok(slug.chars().take(128).collect())
    }
}

pub(super) fn map_slug_conflict(e: sqlx::Error) -> AppError {
    match &e {
        sqlx::Error::Database(db_err) => {
            let msg = db_err.message().to_lowercase();
            if msg.contains("unique") && msg.contains("slug") {
                return AppError::Conflict("slug 已被占用，请换一个".to_string());
            }
            AppError::Sqlx(e)
        }
        _ => AppError::Sqlx(e),
    }
}

pub(super) async fn sync_tags(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    post_id: i64,
    tags: &[String],
) -> Result<(), AppError> {
    for tag in tags {
        sqlx::query("INSERT OR IGNORE INTO tags (name) VALUES (?)")
            .bind(tag)
            .execute(&mut **tx)
            .await?;
        let tag_id: i64 = sqlx::query_scalar("SELECT id FROM tags WHERE name = ?")
            .bind(tag)
            .fetch_one(&mut **tx)
            .await?;
        sqlx::query("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)")
            .bind(post_id)
            .bind(tag_id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

