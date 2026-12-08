package handlers

import (
	"database/sql"

	"blog-backend-go/config"
)

// Handler 统一处理器入口，嵌入 Blog 与 Admin 所有方法。
type Handler struct {
	*BlogHandlers
	*AdminHandlers
}

// New 创建统一处理器。
func New(db *sql.DB, cfg *config.Config, webauthn interface{}) *Handler {
	bh := NewBlogHandlers(db, cfg)
	return &Handler{
		BlogHandlers:  bh,
		AdminHandlers: NewAdminHandlers(db, cfg),
	}
}
