//! 管理端图片上传 + 公共媒体读取。
//!
//! - POST /api/admin/uploads —— multipart 上传：图片 ≤8MB（png/jpeg/gif/webp/avif），视频 ≤19MB（mp4/webm）
//! - GET  /api/media/{name}  —— 公共：解密并流式返回图片（immutable 缓存）

use crate::{
    error::AppError,
    state::AppState,
    storage::MediaStore,
};
use axum::{
    extract::{Multipart, Path, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use serde_json::json;

use super::auth::AdminSession;

// ---------- 图片上传 ----------

pub async fn upload(
    State(state): State<AppState>,
    _session: AdminSession,
    mut multipart: Multipart,
) -> Result<impl IntoResponse, AppError> {
    let mut data: Option<Vec<u8>> = None;
    let mut content_type = String::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("multipart 解析失败：{e}")))?
    {
        if field.name() != Some("file") {
            continue;
        }
        content_type = field.content_type().unwrap_or("").to_string();
        let bytes = field
            .bytes()
            .await
            .map_err(|e| AppError::BadRequest(format!("读取上传内容失败：{e}")))?;
        data = Some(bytes.to_vec());
    }
    let data = data.ok_or_else(|| AppError::BadRequest("缺少文件字段（file）".into()))?;
    // 分档校验（与 storage::media_limit 对齐）：图片 ≤8MB；视频 ≤19MB（TG 20MB getFile 上限留余量）
    let is_video = content_type.starts_with("video/");
    let max_bytes: u64 = if is_video { 19 * 1024 * 1024 } else { 8 * 1024 * 1024 };
    if data.len() as u64 > max_bytes {
        return Err(AppError::BadRequest(if is_video {
            "单个视频不能超过 19MB（MP4 / WebM）".to_string()
        } else {
            "单张图片不能超过 8MB".to_string()
        }));
    }
    let store = MediaStore {
        pool: state.pool.clone(),
        cfg: state.cfg.clone(),
        master_key: state.content_key,
    };
    let stored = store.store(&data, &content_type).await?;
    Ok(Json(json!({
        "ok": true,
        "url": stored.url,
        "sha256": stored.sha256,
        "content_type": stored.content_type,
        "size": stored.size,
    })))
}

/// GET /api/media/<sha256>.<ext> —— 公共读取，解密流式返回。
pub async fn media_get(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let (sha, _ext) = name
        .rsplit_once('.')
        .ok_or(AppError::NotFound)?;
    let store = MediaStore {
        pool: state.pool.clone(),
        cfg: state.cfg.clone(),
        master_key: state.content_key,
    };
    let (bytes, content_type) = store.fetch(sha).await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable".to_string()),
            (header::ETAG, format!("\"{sha}\"")),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        bytes,
    ))
}

