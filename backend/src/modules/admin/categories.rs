//! 管理端 API（按领域拆分；详见 mod.rs 的 re-export）。

//! 分类管理（单分类；名称唯一，slug 稳定）。

use crate::{
    db,
    error::AppError,
    state::AppState,
};
use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;

use super::super::auth::AdminSession;

// ========== 分类管理（单分类；名称唯一，slug 稳定） ==========

#[derive(Deserialize)]
pub struct CategoryInput {
    pub name: String,
}

/// GET /api/admin/categories
pub async fn list_categories_admin(
    State(state): State<AppState>,
    _session: AdminSession,
) -> Result<impl IntoResponse, AppError> {
    let rows: Vec<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT c.id, c.name, c.slug, COUNT(p.id) AS n, c.created_at
         FROM categories c LEFT JOIN posts p ON p.category_id = c.id
         GROUP BY c.id ORDER BY n DESC, c.name",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(serde_json::json!({
        "categories": rows.into_iter().map(|(id, name, slug, count, created_at)| serde_json::json!({
            "id": id, "name": name, "slug": slug, "count": count, "created_at": created_at,
        })).collect::<Vec<_>>(),
    })))
}

/// POST /api/admin/categories —— 创建（名称唯一；slug 自动生成且稳定）
pub async fn create_category(
    State(state): State<AppState>,
    _session: AdminSession,
    Json(input): Json<CategoryInput>,
) -> Result<impl IntoResponse, AppError> {
    let name = input.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 {
        return Err(AppError::BadRequest("分类名不能为空且不超过 64 字符".into()));
    }
    let id = db::category_id_by_name(&state.pool, &name).await?;
    Ok(Json(serde_json::json!({ "ok": true, "id": id })))
}

/// PUT /api/admin/categories/{id} —— 重命名（slug 保持不变，URL 不失效）
pub async fn rename_category(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
    Json(input): Json<CategoryInput>,
) -> Result<impl IntoResponse, AppError> {
    let name = input.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 {
        return Err(AppError::BadRequest("分类名不能为空且不超过 64 字符".into()));
    }
    let result = sqlx::query("UPDATE categories SET name = ? WHERE id = ?")
        .bind(&name)
        .bind(id)
        .execute(&state.pool)
        .await
        .map_err(|e| match &e {
            sqlx::Error::Database(db_err) if db_err.is_unique_violation() => {
                AppError::Conflict("同名分类已存在".into())
            }
            _ => AppError::Sqlx(e),
        })?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// DELETE /api/admin/categories/{id} —— 删除分类；文章保留并变为未分类（ON DELETE SET NULL）
pub async fn delete_category(
    State(state): State<AppState>,
    _session: AdminSession,
    Path(id): Path<i64>,
) -> Result<impl IntoResponse, AppError> {
    let result = sqlx::query("DELETE FROM categories WHERE id = ?")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}
