//! 公开 API：文章列表 / 详情 / 标签 / 浏览量 + 健康检查 + RSS。

use crate::{
    crypto, db,
    error::AppError,
    models::{ListParams, PostFull, PostListResponse},
    settings,
    state::AppState,
};
use axum::{
    extract::{Path, Query, State},
    http::header,
    response::IntoResponse,
    Json,
};

use super::common::{rows_to_summaries, PostRow};

const PER_PAGE: i64 = 9;
const COLS: &str = "p.id, p.slug, p.title, p.excerpt, p.published, p.view_count, p.like_count, p.created_at, p.updated_at, p.published_at";

/// GET /api/health
pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    let (site_name, accent) = settings::load(&state.pool, &state.cfg)
        .await
        .map(|s| (s.site_name, s.accent))
        .unwrap_or_else(|_| (state.cfg.site_name.clone(), crate::settings::DEFAULT_ACCENT.to_string()));
    Json(serde_json::json!({
        "status": "ok",
        "service": "blog-backend",
        "version": env!("CARGO_PKG_VERSION"),
        "site_name": site_name,
        "accent": accent,
    }))
}

/// GET /api/posts?q=&tag=&category=&month=&sort=latest|oldest|hot&cursor=&page=1&per_page=9
///
/// 分页：默认 keyset 游标（百万级文章下恒定 O(limit)）；
/// 仍兼容 ?page=N 的 OFFSET（旧调用方），但新前端一律用 cursor。
pub async fn list_posts(
    State(state): State<AppState>,
    Query(params): Query<ListParams>,
) -> Result<Json<PostListResponse>, AppError> {
    let sort = params.sort.as_deref().map(str::trim).unwrap_or("latest").to_string();
    if !matches!(sort.as_str(), "latest" | "oldest" | "hot") {
        return Err(AppError::BadRequest("sort 只支持 latest|oldest|hot".into()));
    }
    let per_page = params.per_page.unwrap_or(PER_PAGE).clamp(1, 30);
    let key_expr = "COALESCE(p.published_at, p.created_at)";
    let hot_expr = "(p.view_count + p.like_count * 5)";
    let (order_sql, key_dir_asc): (String, bool) = match sort.as_str() {
        "oldest" => (format!("{key_expr} ASC, p.id ASC"), true),
        "hot" => (format!("{hot_expr} DESC, p.id DESC"), false),
        _ => (format!("{key_expr} DESC, p.id DESC"), false),
    };

    // 绑定值：按 WHERE 拼装顺序入队
    enum Bind {
        S(String),
        I(i64),
    }
    let mut binds: Vec<Bind> = Vec::new();
    let mut wheres = vec!["p.published = 1".to_string()];

    if let Some(q) = params.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let fts_ids = db::fts_search(&state.pool, state.cfg.fts_enabled, q).await;
        if state.cfg.fts_enabled && fts_ids.len() <= 5000 {
            if fts_ids.is_empty() {
                wheres.push("0 = 1".to_string());
            } else {
                let placeholders = fts_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
                wheres.push(format!("p.id IN ({placeholders})"));
                binds.extend(fts_ids.into_iter().map(Bind::I));
            }
        } else {
            wheres.push("(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%')".to_string());
            binds.push(Bind::S(q.to_string()));
            binds.push(Bind::S(q.to_string()));
        }
    }
    if let Some(tag) = params.tag.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        wheres.push(
            "EXISTS (SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id = p.id AND t.name = ?)".to_string(),
        );
        binds.push(Bind::S(tag.to_string()));
    }
    if let Some(cat) = params.category.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        wheres.push(
            "EXISTS (SELECT 1 FROM categories c WHERE c.id = p.category_id AND c.slug = ?)".to_string(),
        );
        binds.push(Bind::S(cat.to_string()));
    }
    if let Some(month) = params.month.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if month.len() != 7 || !month.bytes().enumerate().all(|(i, b)| (i == 4 && b == b'-') || b.is_ascii_digit()) {
            return Err(AppError::BadRequest("month 需要 YYYY-MM 形式".into()));
        }
        wheres.push("substr(p.published_at, 1, 7) = ?".to_string());
        binds.push(Bind::S(month.to_string()));
    }

    // keyset 游标：payload = "<key>|<id>"（热度为整数分，其它为 SQLite 日期串），hex 编码
    // 总数只按过滤条件（不含游标）
    let base_where_sql = wheres.join(" AND ");
    let base_bind_count = binds.len();

    let mut cursor_mode = false;
    if let Some(cursor) = params.cursor.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let raw = hex::decode(cursor).map_err(|_| AppError::BadRequest("非法游标".into()))?;
        let text = String::from_utf8(raw).map_err(|_| AppError::BadRequest("非法游标".into()))?;
        let (k, id_s) = text.rsplit_once('|').ok_or_else(|| AppError::BadRequest("非法游标".into()))?;
        let last_id: i64 = id_s.parse().map_err(|_| AppError::BadRequest("非法游标".into()))?;
        let cmp = if key_dir_asc { ">" } else { "<" };
        if sort == "hot" {
            let score: i64 = k.parse().map_err(|_| AppError::BadRequest("非法游标".into()))?;
            wheres.push(format!("({hot_expr} {cmp} ? OR ({hot_expr} = ? AND p.id {cmp} ?))"));
            binds.push(Bind::I(score));
            binds.push(Bind::I(score));
            binds.push(Bind::I(last_id));
        } else {
            wheres.push(format!("({key_expr} {cmp} ? OR ({key_expr} = ? AND p.id {cmp} ?))"));
            binds.push(Bind::S(k.to_string()));
            binds.push(Bind::S(k.to_string()));
            binds.push(Bind::I(last_id));
        }
        cursor_mode = true;
    }
    let where_sql = wheres.join(" AND ");

    let count_sql = format!("SELECT COUNT(*) FROM posts p WHERE {base_where_sql}");
    let mut q = sqlx::query_scalar::<_, i64>(&count_sql);
    for b in &binds[..base_bind_count] {
        q = match b {
            Bind::S(v) => q.bind(v),
            Bind::I(v) => q.bind(v),
        };
    }
    let total: i64 = q.fetch_one(&state.pool).await?;

    // 取 per_page + 1 行判断是否还有下一页
    let page = params.page.unwrap_or(1).clamp(1, 10_000);
    let list_sql = if cursor_mode {
        format!("SELECT {COLS} FROM posts p WHERE {where_sql} ORDER BY {order_sql} LIMIT ?")
    } else {
        let offset = (page - 1) * per_page;
        format!("SELECT {COLS} FROM posts p WHERE {where_sql} ORDER BY {order_sql} LIMIT ? OFFSET {offset}")
    };
    let mut q = sqlx::query_as::<_, PostRow>(&list_sql);
    for b in &binds {
        q = match b {
            Bind::S(v) => q.bind(v),
            Bind::I(v) => q.bind(v),
        };
    }
    let mut rows = q.bind(per_page + 1).fetch_all(&state.pool).await?;
    let has_more = rows.len() as i64 > per_page;
    if has_more {
        rows.truncate(per_page as usize);
    }
    let next_cursor = if has_more {
        rows.last().map(|r| make_cursor(&sort, r))
    } else {
        None
    };

    Ok(Json(PostListResponse {
        posts: rows_to_summaries(&state.pool, rows).await?,
        total,
        page,
        per_page,
        next_cursor,
    }))
}

/// 由最后一行生成不透明游标：hex("<key>|<id>")
fn make_cursor(sort: &str, row: &PostRow) -> String {
    let key = if sort == "hot" {
        (row.view_count + row.like_count * 5).to_string()
    } else {
        row.published_at.clone().unwrap_or_else(|| row.created_at.clone())
    };
    hex::encode(format!("{key}|{}", row.id))
}

/// GET /api/posts/{slug}
pub async fn get_post(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Json<PostFull>, AppError> {
    let sql = format!("SELECT {COLS} FROM posts p WHERE p.slug = ? AND p.published = 1");
    let row: Option<PostRow> = sqlx::query_as::<_, PostRow>(&sql)
        .bind(&slug)
        .fetch_optional(&state.pool)
        .await?;
    let row = row.ok_or(AppError::NotFound)?;
    let post_id = row.id;
    let tags = db::tags_of(&state.pool, post_id).await?;
    let category = db::category_of(&state.pool, post_id).await?;
    let cipher: Option<Vec<u8>> = sqlx::query_scalar("SELECT content_cipher FROM posts WHERE id = ?")
        .bind(row.id)
        .fetch_one(&state.pool)
        .await?;
    let content_md = cipher
        .as_deref()
        .map(|c| crypto::decrypt_str(&db::post_key(&state.content_key), c))
        .transpose()?
        .unwrap_or_default();
    let content_html = crate::markdown::render_markdown(&content_md);
    let summary = row.into_summary(tags, category);
    let (effect_preset, effect_css, effect_js) = db::effects_of(&state.pool, post_id).await.unwrap_or_default();
    Ok(Json(PostFull {
        summary,
        content_md,
        content_html,
        effect_preset,
        effect_css,
        effect_js,
    }))
}

/// POST /api/posts/{slug}/view —— 浏览量 +1（仅统计已发布文章）
pub async fn view_post(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    let result = sqlx::query("UPDATE posts SET view_count = view_count + 1 WHERE slug = ? AND published = 1")
        .bind(&slug)
        .execute(&state.pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// GET /api/tags —— 标签 + 文章数
pub async fn list_tags(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, AppError> {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT t.name, COUNT(pt.post_id) AS n
         FROM tags t JOIN post_tags pt ON pt.tag_id = t.id
         JOIN posts p ON p.id = pt.post_id AND p.published = 1
         GROUP BY t.id ORDER BY n DESC, t.name",
    )
    .fetch_all(&state.pool)
    .await?;
    let tags: Vec<_> = rows
        .into_iter()
        .map(|(name, count)| serde_json::json!({ "name": name, "count": count }))
        .collect();
    Ok(Json(serde_json::json!({ "tags": tags })))
}

/// GET /rss.xml
pub async fn rss(State(state): State<AppState>) -> Result<impl IntoResponse, AppError> {
    let sql = format!(
        "SELECT {COLS} FROM posts p WHERE p.published = 1 ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.id DESC LIMIT 20"
    );
    let rows = sqlx::query_as::<_, PostRow>(&sql)
        .fetch_all(&state.pool)
        .await?;
    let posts = rows_to_summaries(&state.pool, rows).await?;
    let base = &state.cfg.public_base_url;
    let site_name = settings::load(&state.pool, &state.cfg)
        .await
        .map(|s| s.site_name)
        .unwrap_or_else(|_| state.cfg.site_name.clone());

    let mut items = String::new();
    for p in &posts {
        items.push_str(&format!(
            "<item><title>{title}</title><link>{base}/post.html?slug={slug}</link><guid isPermaLink=\"true\">{base}/post.html?slug={slug}</guid><pubDate>{date}</pubDate><description>{excerpt}</description></item>\n",
            title = xml_escape(&p.title),
            slug = xml_escape(&p.slug),
            date = xml_escape(&rfc822_from_sqlite(p.published_at.as_deref().unwrap_or(&p.created_at))),
            excerpt = xml_escape(&p.excerpt),
        ));
    }

    let body = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>{site_name}</title>
<link>{base}</link>
<description>自托管博客</description>
{items}</channel></rss>"#,
        site_name = xml_escape(&site_name),
        base = xml_escape(base),
        items = items,
    );

    Ok((
        [(header::CONTENT_TYPE, "application/rss+xml; charset=utf-8")],
        body,
    ))
}

/// SQLite datetime('now') → RFC-822（RSS pubDate）。失败时原样返回。
fn rfc822_from_sqlite(dt: &str) -> String {
    // 输入形如 "2026-12-07 08:30:00"
    let mut it = dt.split_whitespace();
    let (Some(date_part), Some(time_part)) = (it.next(), it.next()) else { return dt.to_string() };
    let d: Vec<i64> = date_part.split('-').filter_map(|p| p.parse().ok()).collect();
    let t: Vec<i64> = time_part.split(':').filter_map(|p| p.parse().ok()).collect();
    if d.len() != 3 || t.len() != 3 { return dt.to_string() }
    let (y, m, day) = (d[0], d[1], d[2]);
    let (hh, mm, ss) = (t[0], t[1], t[2]);
    // days-from-civil（Howard Hinnant 算法），用于算星期
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let weekday = (days.rem_euclid(7) + 4) % 7; // 1970-01-01 = 周四 = 4
    const WD: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MO: [&str; 12] = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    if !(1..=12).contains(&m) { return dt.to_string() }
    format!("{wd}, {day:02} {mo} {y:04} {hh:02}:{mm:02}:{ss:02} GMT",
        wd = WD[weekday as usize],
        mo = MO[(m - 1) as usize],
        day = day,
        hh = hh, mm = mm, ss = ss)
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// GET /api/archive —— 按月归档（升序的年月 + 篇数）
pub async fn archive(State(state): State<AppState>) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(Option<String>, i64)> = sqlx::query_as(
        "SELECT substr(published_at, 1, 7) AS m, COUNT(*) AS n FROM posts WHERE published = 1 AND published_at IS NOT NULL GROUP BY m ORDER BY m DESC",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(serde_json::json!({
        "months": rows.into_iter().filter_map(|(m, n)| m.map(|month| serde_json::json!({ "month": month, "count": n }))).collect::<Vec<_>>(),
    })))
}

/// GET /api/categories —— 公开分类列表（带文章数）
pub async fn list_categories(State(state): State<AppState>) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT c.name, c.slug, COUNT(p.id) AS n FROM categories c LEFT JOIN posts p ON p.category_id = c.id AND p.published = 1 GROUP BY c.id ORDER BY n DESC, c.name",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(serde_json::json!({
        "categories": rows.into_iter().map(|(name, slug, count)| serde_json::json!({ "name": name, "slug": slug, "count": count })).collect::<Vec<_>>(),
    })))
}
