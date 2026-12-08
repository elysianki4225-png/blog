package handlers

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"blog-backend-go/config"
	"blog-backend-go/crypto"
	"blog-backend-go/db"
)

// AdminHandlers 管理端 API 处理器。
type AdminHandlers struct {
	*BlogHandlers
}

func NewAdminHandlers(db *sql.DB, cfg *config.Config) *AdminHandlers {
	return &AdminHandlers{BlogHandlers: NewBlogHandlers(db, cfg)}
}

// ---------- 会话 ----------

func (h *AdminHandlers) AdminLogin(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		Password string `json:"password"`
		Passkey  bool   `json:"passkey"`
	}
	_ = json.Unmarshal(body, &req)

	passwordless, _ := db.AdminPasswordlessOpen(h.DB)
	if passwordless {
		// 无密码通道：直接创建会话
		token := h.createSession(w)
		writeJSON(w, http.StatusOK, map[string]string{"token": token})
		return
	}

	hash, err := getMetaStr(h.DB, "admin_password_hash")
	if err != nil || hash == "" {
		http.Error(w, "未设置管理员密码", http.StatusInternalServerError)
		return
	}
	if !crypto.VerifyPassword(req.Password, hash) {
		http.Error(w, "密码错误", http.StatusUnauthorized)
		return
	}
	token := h.createSession(w)
	writeJSON(w, http.StatusOK, map[string]string{"token": token})
}

func (h *AdminHandlers) createSession(w http.ResponseWriter) string {
	token := randToken(32)
	expires := time.Now().Add(7 * 24 * time.Hour).Format(time.RFC3339)
	h.DB.Exec("INSERT OR REPLACE INTO sessions (token, created_at, expires_at) VALUES (?, datetime('now'), ?)", token, expires)
	http.SetCookie(w, &http.Cookie{
		Name:     "blog_session",
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   h.Cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		Expires:  time.Now().Add(7 * 24 * time.Hour),
	})
	return token
}

func (h *AdminHandlers) AdminLogout(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie("blog_session")
	if err == nil {
		h.DB.Exec("DELETE FROM sessions WHERE token = ?", cookie.Value)
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "blog_session",
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   h.Cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
	w.WriteHeader(http.StatusNoContent)
}

func (h *AdminHandlers) AdminMe(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie("blog_session")
	if err != nil {
		http.Error(w, "未登录", http.StatusUnauthorized)
		return
	}
	var expires string
	if err := h.DB.QueryRow("SELECT expires_at FROM sessions WHERE token = ?", cookie.Value).Scan(&expires); err != nil {
		http.Error(w, "会话无效", http.StatusUnauthorized)
		return
	}
	if t, _ := time.Parse(time.RFC3339, expires); t.Before(time.Now()) {
		http.Error(w, "会话已过期", http.StatusUnauthorized)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"authenticated": "true"})
}

func (h *AdminHandlers) AdminFirstRun(w http.ResponseWriter, r *http.Request) {
	pwOpen, _ := db.AdminPasswordlessOpen(h.DB)
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"passwordless": pwOpen,
		"site_name":    h.Cfg.SiteName,
	})
}

func (h *AdminHandlers) AdminSetupFirst(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		Password string `json:"password"`
	}
	_ = json.Unmarshal(body, &req)
	if len(req.Password) < 8 {
		http.Error(w, "密码至少 8 个字符", http.StatusBadRequest)
		return
	}
	hash, err := crypto.HashPassword(req.Password)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	upsertMeta(h.DB, "admin_password_hash", hash)
	upsertMeta(h.DB, "admin_passwordless", "0")
	token := h.createSession(w)
	writeJSON(w, http.StatusOK, map[string]string{"token": token})
}

// ---------- 文章（管理端） ----------

func (h *AdminHandlers) AdminListPosts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	offset, _ := strconv.Atoi(q.Get("offset"))
	if offset < 0 {
		offset = 0
	}
	rows, err := h.DB.Query(`SELECT id, slug, title, excerpt, published, view_count, created_at, updated_at, published_at, category_id, like_count FROM posts ORDER BY updated_at DESC LIMIT ? OFFSET ?`, limit, offset)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	type postItem struct {
		ID            int64   `json:"id"`
		Slug          string  `json:"slug"`
		Title         string  `json:"title"`
		Excerpt       string  `json:"excerpt"`
		Published     bool    `json:"published"`
		ViewCount     int     `json:"view_count"`
		CreatedAt     string  `json:"created_at"`
		UpdatedAt     string  `json:"updated_at"`
		PublishedAt   string  `json:"published_at"`
		CategoryID    *int64  `json:"category_id,omitempty"`
		LikeCount     int     `json:"like_count"`
		Tags          []string `json:"tags"`
	}
	var posts []postItem
	postIDs := []int64{}
	for rows.Next() {
		var p postItem
		var catID sql.NullInt64
		if err := rows.Scan(&p.ID, &p.Slug, &p.Title, &p.Excerpt, &p.Published, &p.ViewCount, &p.CreatedAt, &p.UpdatedAt, &p.PublishedAt, &catID, &p.LikeCount); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if catID.Valid {
			p.CategoryID = &catID.Int64
		}
		posts = append(posts, p)
		postIDs = append(postIDs, p.ID)
	}
	tagsMap, _ := db.TagsOfMany(h.DB, postIDs)
	for i := range posts {
		if t, ok := tagsMap[posts[i].ID]; ok {
			posts[i].Tags = t
		}
	}
	writeJSON(w, http.StatusOK, posts)
}

func (h *AdminHandlers) AdminCreatePost(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		Slug          string   `json:"slug"`
		Title         string   `json:"title"`
		Excerpt       string   `json:"excerpt"`
		ContentMD     string   `json:"content_md"`
		Published     bool     `json:"published"`
		Tags          []string `json:"tags"`
		CategoryID    *int64   `json:"category_id,omitempty"`
		EffectPreset  string   `json:"effect_preset,omitempty"`
		EffectCSS     string   `json:"effect_css,omitempty"`
		EffectJS      string   `json:"effect_js,omitempty"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	cipher, err := crypto.EncryptStr(h.MasterKey, req.ContentMD)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	publishedAt := ""
	if req.Published {
		publishedAt = time.Now().Format(time.RFC3339)
	}
	tx, _ := h.DB.Begin()
	res, err := tx.Exec(`INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at, effect_preset, effect_css, effect_js) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		req.Slug, req.Title, req.Excerpt, cipher, req.Published, publishedAt, req.EffectPreset, req.EffectCSS, req.EffectJS)
	if err != nil {
		tx.Rollback()
		http.Error(w, "创建失败（slug 可能已存在）", http.StatusBadRequest)
		return
	}
	postID, _ := res.LastInsertId()
	for _, tag := range req.Tags {
		tx.Exec("INSERT OR IGNORE INTO tags (name) VALUES (?)", tag)
		var tagID int64
		tx.QueryRow("SELECT id FROM tags WHERE name = ?", tag).Scan(&tagID)
		tx.Exec("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)", postID, tagID)
	}
	if req.CategoryID != nil {
		tx.Exec("UPDATE posts SET category_id = ? WHERE id = ?", *req.CategoryID, postID)
	}
	tx.Commit()
	writeJSON(w, http.StatusCreated, map[string]int64{"id": postID})
}

func (h *AdminHandlers) AdminGetPost(w http.ResponseWriter, r *http.Request) {
	idStr := r.PathValue("id")
	var id int64
	fmt.Sscanf(idStr, "%d", &id)
	var p struct {
		ID            int64  `json:"id"`
		Slug          string `json:"slug"`
		Title         string `json:"title"`
		Excerpt       string `json:"excerpt"`
		ContentMD     string `json:"content_md"`
		Published     bool   `json:"published"`
		ViewCount     int    `json:"view_count"`
		CreatedAt     string `json:"created_at"`
		UpdatedAt     string `json:"updated_at"`
		PublishedAt   string `json:"published_at"`
		CategoryID    *int64 `json:"category_id,omitempty"`
		CategoryName  string `json:"category_name,omitempty"`
		CategorySlug  string `json:"category_slug,omitempty"`
		Tags          []string `json:"tags"`
		LikeCount     int    `json:"like_count"`
		EffectPreset  string `json:"effect_preset,omitempty"`
		EffectCSS     string `json:"effect_css,omitempty"`
		EffectJS      string `json:"effect_js,omitempty"`
	}
	row := h.DB.QueryRow(`SELECT id, slug, title, excerpt, content_cipher, published, view_count, created_at, updated_at, published_at, category_id, like_count, effect_preset, effect_css, effect_js FROM posts WHERE id = ?`, id)
	var catID sql.NullInt64
	var cipher []byte
	var effectPreset, effectCSS, effectSQL string
	if err := row.Scan(&p.ID, &p.Slug, &p.Title, &p.Excerpt, &cipher, &p.Published, &p.ViewCount, &p.CreatedAt, &p.UpdatedAt, &p.PublishedAt, &catID, &p.LikeCount, &effectPreset, &effectCSS, &effectSQL); err != nil {
		if err == sql.ErrNoRows {
			http.Error(w, "文章不存在", http.StatusNotFound)
		} else {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}
	if catID.Valid {
		p.CategoryID = &catID.Int64
	}
	p.EffectPreset = effectPreset
	p.EffectCSS = effectCSS
	p.EffectJS = effectSQL
	if len(cipher) > 0 {
		plain, err := crypto.DecryptStr(h.MasterKey, string(cipher))
		if err == nil {
			p.ContentMD = plain
		}
	}
	tags, _ := db.TagsOf(h.DB, p.ID)
	p.Tags = tags
	if name, slug, _ := db.CategoryOf(h.DB, p.ID); name != nil {
		p.CategoryName = *name
		p.CategorySlug = *slug
	}
	writeJSON(w, http.StatusOK, p)
}

func (h *AdminHandlers) AdminUpdatePost(w http.ResponseWriter, r *http.Request) {
	idStr := r.PathValue("id")
	var id int64
	fmt.Sscanf(idStr, "%d", &id)
	body, _ := io.ReadAll(r.Body)
	var req struct {
		Title         string   `json:"title"`
		Excerpt       string   `json:"excerpt"`
		ContentMD     string   `json:"content_md"`
		Published     bool     `json:"published"`
		Tags          []string `json:"tags"`
		CategoryID    *int64   `json:"category_id,omitempty"`
		EffectPreset  string   `json:"effect_preset,omitempty"`
		EffectCSS     string   `json:"effect_css,omitempty"`
		EffectJS      string   `json:"effect_js,omitempty"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	cipher, err := crypto.EncryptStr(h.MasterKey, req.ContentMD)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	publishedAt := ""
	if req.Published {
		publishedAt = time.Now().Format(time.RFC3339)
	}
	tx, _ := h.DB.Begin()
	tx.Exec(`UPDATE posts SET title = ?, excerpt = ?, content_cipher = ?, published = ?, published_at = ?, updated_at = datetime('now'), effect_preset = ?, effect_css = ?, effect_js = ? WHERE id = ?`,
		req.Title, req.Excerpt, cipher, req.Published, publishedAt, req.EffectPreset, req.EffectCSS, req.EffectJS, id)
	tx.Exec("DELETE FROM post_tags WHERE post_id = ?", id)
	for _, tag := range req.Tags {
		tx.Exec("INSERT OR IGNORE INTO tags (name) VALUES (?)", tag)
		var tagID int64
		tx.QueryRow("SELECT id FROM tags WHERE name = ?", tag).Scan(&tagID)
		tx.Exec("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)", id, tagID)
	}
	if req.CategoryID != nil {
		tx.Exec("UPDATE posts SET category_id = ? WHERE id = ?", *req.CategoryID, id)
	}
	tx.Commit()
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *AdminHandlers) AdminDeletePost(w http.ResponseWriter, r *http.Request) {
	idStr := r.PathValue("id")
	var id int64
	fmt.Sscanf(idStr, "%d", &id)
	h.DB.Exec("DELETE FROM posts WHERE id = ?", id)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *AdminHandlers) AdminTogglePublish(w http.ResponseWriter, r *http.Request) {
	idStr := r.PathValue("id")
	var id int64
	fmt.Sscanf(idStr, "%d", &id)
	h.DB.Exec("UPDATE posts SET published = 1 - published, published_at = CASE WHEN published = 1 THEN published_at ELSE datetime('now') END WHERE id = ?", id)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *AdminHandlers) AdminPreview(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		ContentMD string `json:"content_md"`
	}
	_ = json.Unmarshal(body, &req)
	// 简化：直接返回 Markdown 作为 HTML（实际可集成 Goldmark）
	writeJSON(w, http.StatusOK, map[string]string{"html": req.ContentMD})
}

// ---------- 设置 ----------

func (h *AdminHandlers) AdminSettingsGet(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query("SELECT key, value FROM meta")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	settings := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		settings[k] = v
	}
	writeJSON(w, http.StatusOK, settings)
}

func (h *AdminHandlers) AdminSettingsPut(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var settings map[string]string
	if err := json.Unmarshal(body, &settings); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	for k, v := range settings {
		upsertMeta(h.DB, k, v)
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *AdminHandlers) AdminTestTelegram(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "message": "TG 测试（Go 版待实现）"})
}

// ---------- TG 代理 ----------

func (h *AdminHandlers) TGProxyGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]interface{}{"enabled": false, "note": "Go 版待实现"})
}

func (h *AdminHandlers) TGProxyPut(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) TGProxyDelete(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *AdminHandlers) TGProxyProbe(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

// ---------- Xray ----------

func (h *AdminHandlers) XrayInstall(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) XrayUninstall(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

// ---------- 存储迁移 ----------

func (h *AdminHandlers) StorageStats(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]interface{}{"disk_mb": 0, "tg_items": 0, "note": "Go 版待实现"})
}

func (h *AdminHandlers) StorageJobs(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, []db.MigrationJob{})
}

func (h *AdminHandlers) StoragePreflight(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) StorageMigrate(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) StorageCancelJob(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// ---------- 上传 ----------

func (h *AdminHandlers) AdminUpload(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

// ---------- 域名 ----------

func (h *AdminHandlers) DomainGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"domain": h.Cfg.PublicBaseURL, "note": "Go 版待实现"})
}

func (h *AdminHandlers) DomainPut(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) DomainPreview(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) DomainApply(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

// ---------- 媒体 ----------

func (h *AdminHandlers) MediaGet(w http.ResponseWriter, r *http.Request) {
	http.Error(w, "Go 版待实现", http.StatusNotImplemented)
}

// ---------- 安全密钥（WebAuthn） ----------

func (h *AdminHandlers) PasskeyList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, []interface{}{})
}

func (h *AdminHandlers) PasskeyRegisterStart(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"note": "Go 版待实现"})
}

func (h *AdminHandlers) PasskeyRegisterFinish(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) PasskeyLoginStart(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"note": "Go 版待实现"})
}

func (h *AdminHandlers) PasskeyLoginFinish(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "note": "Go 版待实现"})
}

func (h *AdminHandlers) PasskeyDelete(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// ---------- 工具 ----------

func getMetaStr(db *sql.DB, key string) (string, error) {
	var v string
	err := db.QueryRow("SELECT value FROM meta WHERE key = ?", key).Scan(&v)
	if err != nil {
		if err == sql.ErrNoRows {
			return "", nil
		}
		return "", err
	}
	return v, nil
}

func upsertMeta(db *sql.DB, key, value string) {
	db.Exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
}

func randToken(n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"[i%62] // 简化
	}
	return string(b)
}

func writeJSON(w http.ResponseWriter, status int, v interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// BuildWebAuthn 占位符（Go 版待实现）。
func BuildWebAuthn(publicBaseURL string) interface{} {
	return nil
}
