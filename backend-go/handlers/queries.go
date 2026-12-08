package handlers

import (
	"crypto/rand"
	"database/sql"
	"strings"
)

// readRandom 密码学安全随机字节。
func readRandom(buf []byte) (int, error) { return rand.Read(buf) }

// ftsSearch 全文搜索，返回命中的 post id（单次最多 5001 条；未启用/失败返回空）。
func (h *Handler) ftsSearch(q string) []int64 {
	if !h.Cfg.FTSEnabled {
		return nil
	}
	matchQ := ftsMatchQuery(q)
	if matchQ == "" {
		return nil
	}
	rows, err := h.DB.Query("SELECT post_id FROM posts_fts WHERE posts_fts MATCH ? LIMIT 5001", matchQ)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil
		}
		ids = append(ids, id)
	}
	return ids
}

// ftsMatchQuery 用户输入 → 安全 FTS MATCH 表达式（逐 token 加引号，AND 连接）。
func ftsMatchQuery(q string) string {
	var parts []string
	for _, t := range strings.Fields(q) {
		t = strings.ReplaceAll(t, `"`, `""`)
		parts = append(parts, `"`+t+`"`)
	}
	return strings.Join(parts, " AND ")
}

// ftsUpsert 写入/更新一条 FTS 索引（disabled 时跳过）。
func (h *Handler) ftsUpsert(postID int64, title, excerpt, body string) {
	if !h.Cfg.FTSEnabled {
		return
	}
	h.DB.Exec("DELETE FROM posts_fts WHERE post_id = ?", postID)
	h.DB.Exec("INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)", postID, title, excerpt, body)
}

// ftsDelete 删除一条 FTS 索引。
func (h *Handler) ftsDelete(postID int64) {
	if !h.Cfg.FTSEnabled {
		return
	}
	h.DB.Exec("DELETE FROM posts_fts WHERE post_id = ?", postID)
}

// tagsOfMany 批量取文章标签（post_id → 标签名列表，按名排序）。
func (h *Handler) tagsOfMany(ids []int64) (map[int64][]string, error) {
	result := map[int64][]string{}
	if len(ids) == 0 {
		return result, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	rows, err := h.DB.Query(
		"SELECT pt.post_id, t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id IN ("+strings.Join(ph, ",")+") ORDER BY t.name",
		args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var postID int64
		var name string
		if err := rows.Scan(&postID, &name); err != nil {
			return nil, err
		}
		result[postID] = append(result[postID], name)
	}
	return result, nil
}

// categoriesOfMany 批量取文章分类（post_id → [name, slug]；无分类时缺键）。
func (h *Handler) categoriesOfMany(ids []int64) (map[int64][2]*string, error) {
	result := map[int64][2]*string{}
	if len(ids) == 0 {
		return result, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	rows, err := h.DB.Query(
		"SELECT p.id, c.name, c.slug FROM posts p JOIN categories c ON c.id = p.category_id WHERE p.id IN ("+strings.Join(ph, ",")+")",
		args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var postID int64
		var name, slug string
		if err := rows.Scan(&postID, &name, &slug); err != nil {
			return nil, err
		}
		n, s := name, slug
		result[postID] = [2]*string{&n, &s}
	}
	return result, nil
}

// sessionValid 校验会话 token 是否有效（未过期）。
func (h *Handler) sessionValid(token string) bool {
	if token == "" {
		return false
	}
	var n int
	err := h.DB.QueryRow("SELECT COUNT(*) FROM sessions WHERE token = ? AND expires_at > datetime('now')", token).Scan(&n)
	return err == nil && n == 1
}

// adminPasswordlessOpen 无密码首次进入通道是否开启（meta admin_passwordless=1 且无 hash）。
func (h *Handler) adminPasswordlessOpen() bool {
	var v string
	if err := h.DB.QueryRow("SELECT value FROM meta WHERE key = 'admin_passwordless'").Scan(&v); err != nil || v != "1" {
		return false
	}
	var hash string
	err := h.DB.QueryRow("SELECT value FROM meta WHERE key = 'admin_password_hash'").Scan(&hash)
	return err == sql.ErrNoRows
}

// getMeta 读 meta，缺键返回 ("", false)。
func (h *Handler) getMeta(key string) (string, bool) {
	var v string
	if err := h.DB.QueryRow("SELECT value FROM meta WHERE key = ?", key).Scan(&v); err != nil {
		return "", false
	}
	return v, true
}

// setMeta 写 meta（upsert）。
func (h *Handler) setMeta(key, value string) error {
	_, err := h.DB.Exec(`INSERT INTO meta (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}
