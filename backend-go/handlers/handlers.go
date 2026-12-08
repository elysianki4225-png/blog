// Package handlers HTTP 处理层：公开 API 与管理端 API。
//
// 错误契约与 Rust AppError 一致：一律 JSON {"error": msg}：
//   400 业务错误、401 "未登录或会话已过期"、404 "资源不存在"、
//   429 "尝试过于频繁，请稍后再试"、500 "数据库错误"。
package handlers

import (
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"blog-backend-go/config"
)

// Handler 公开端点。
type Handler struct {
	DB        *sql.DB
	Cfg       *config.Config
	MasterKey []byte // 安装期生成的固定主密钥（0600 密钥文件）
}

// writeJSON 写 JSON 响应（不转义 HTML，与 Rust serde 字节级一致）。
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		log.Printf("写 JSON 响应失败: %v", err)
	}
}

// writeErr 统一错误形状 {"error": msg}。
func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// serverErr 500（记日志，对外只回通用文案）。
func serverErr(w http.ResponseWriter, err error) {
	log.Printf("服务器错误: %v", err)
	writeErr(w, http.StatusInternalServerError, "服务器内部错误")
}

// dbErr 500 数据库错误（Rust AppError::Sqlx → "数据库错误"）。
func dbErr(w http.ResponseWriter, err error) {
	log.Printf("数据库错误: %v", err)
	writeErr(w, http.StatusInternalServerError, "数据库错误")
}

// notFound 404。
func notFound(w http.ResponseWriter) {
	writeErr(w, http.StatusNotFound, "资源不存在")
}

// decodeJSON 解码请求体到 out（未知字段忽略，与 serde 默认一致）。
func decodeJSON(r *http.Request, out any) error {
	return json.NewDecoder(r.Body).Decode(out)
}

// clientIP 客户端 IP（与 Rust likes.rs 一致）：
// CF-Connecting-IP → X-Real-IP → X-Forwarded-For 首段 → unknown。
func clientIP(r *http.Request) string {
	if v := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); v != "" {
		return v
	}
	if v := strings.TrimSpace(r.Header.Get("X-Real-IP")); v != "" {
		return v
	}
	if v := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); v != "" {
		first, _, _ := strings.Cut(v, ",")
		if first = strings.TrimSpace(first); first != "" {
			return first
		}
	}
	return "unknown"
}

// LoginLimiter 登录限流：窗口内最多 30 次尝试，失败累加，成功清零。
type LoginLimiter struct {
	mu       sync.Mutex
	attempts []time.Time
}

const (
	loginWindow  = 5 * time.Minute
	loginMaxTry  = 30
)

// NewLoginLimiter 创建限流器。
func NewLoginLimiter() *LoginLimiter { return &LoginLimiter{} }

func (l *LoginLimiter) prune(now time.Time) {
	cut := now.Add(-loginWindow)
	i := 0
	for i < len(l.attempts) && l.attempts[i].Before(cut) {
		i++
	}
	l.attempts = l.attempts[i:]
}

// IsLimited 是否已超限（尝试过于频繁）。
func (l *LoginLimiter) IsLimited() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	l.prune(now)
	return len(l.attempts) >= loginMaxTry
}

// RecordFailure 记一次失败尝试。
func (l *LoginLimiter) RecordFailure() {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	l.prune(now)
	l.attempts = append(l.attempts, now)
}

// Reset 成功登录后清零。
func (l *LoginLimiter) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.attempts = nil
}

// serveFile 静态文件服务（fallback：未知路径 → 404 文件）。
func serveFile(w http.ResponseWriter, r *http.Request, fs http.Handler) {
	fs.ServeHTTP(w, r)
}
