package handlers

import (
	"database/sql"
	"encoding/xml"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"blog-backend-go/config"
	"blog-backend-go/crypto"
	"blog-backend-go/db"
)

// BlogHandlers 公开 API 处理器。
type BlogHandlers struct {
	DB           *sql.DB
	Cfg          *config.Config
	MasterKey    []byte
	WebAuthn     interface{}
}

func NewBlogHandlers(db *sql.DB, cfg *config.Config) *BlogHandlers {
	mk := crypto.DeriveKey([]byte(cfg.SiteName), []byte("blog-master-key"))
	return &BlogHandlers{DB: db, Cfg: cfg, MasterKey: mk}
}

// Health 返回后端健康信息。
func (h *BlogHandlers) Health(w http.ResponseWriter, r *http.Request) {
	pwOpen, _ := db.AdminPasswordlessOpen(h.DB)
	resp := map[string]interface{}{
		"status":              "ok",
		"site_name":           h.Cfg.SiteName,
		"public_base_url":     h.Cfg.PublicBaseURL,
		"admin_passwordless":  pwOpen,
		"tg_network":          h.Cfg.TGNetwork,
		"tg_direct":           h.Cfg.TGDirect,
	}
	writeJSON(w, http.StatusOK, resp)
}

// ListPosts 文章列表（支持分页、标签过滤、分类过滤、搜索）。
func (h *BlogHandlers) ListPosts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	offset, _ := strconv.Atoi(q.Get("offset"))
	if offset < 0 {
		offset = 0
	}
	tag := q.Get("tag")
	category := q.Get("category")
	search := q.Get("search")

	base := `FROM posts WHERE published = 1`
	args := []interface{}{}
	argIdx := 1

	if tag != "" {
		base += ` AND id IN (SELECT pt.post_id FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.name = ?)`
		args = append(args, tag)
		argIdx++
	}
	if category != "" {
		base += ` AND category_id = (SELECT id FROM categories WHERE slug = ?)`
		args = append(args, category)
		argIdx++
	}
	if search != "" {
		ids := db.FTS_Search(h.DB, search)
		if len(ids) == 0 {
			writeJSON(w, http.StatusOK, map[string]interface{}{"posts": []interface{}{}, "total": 0})
			return
		}
		placeholders := make([]string, len(ids))
		for i, id := range ids {
			placeholders[i] = fmt.Sprintf("$%d", argIdx+i)
			args = append(args, id)
		}
		base += fmt.Sprintf(" AND id IN (%s)", strings.Join(placeholders, ","))
		argIdx += len(ids)
	}

	countQuery := "SELECT COUNT(*) " + base
	var total int
	h.DB.QueryRow(countQuery, args...).Scan(&total)

	order := ` ORDER BY COALESCE(published_at, created_at) DESC, id DESC`
	limitOffset := fmt.Sprintf(" LIMIT %d OFFSET %d", limit, offset)
	rows, err := h.DB.Query("SELECT id, slug, title, excerpt, published, view_count, created_at, updated_at, published_at, category_id, like_count "+base+order+limitOffset, args...)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	type postItem struct {
		ID            int64  `json:"id"`
		Slug          string `json:"slug"`
		Title         string `json:"title"`
		Excerpt       string `json:"excerpt"`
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
	catsMap, _ := db.CategoriesOfMany(h.DB, postIDs)

	for i := range posts {
		pid := posts[i].ID
		if t, ok := tagsMap[pid]; ok {
			posts[i].Tags = t
		}
		if c, ok := catsMap[pid]; ok {
			posts[i].CategoryName = c[0]
			posts[i].CategorySlug = c[1]
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"posts": posts,
		"total": total,
		"limit": limit,
		"offset": offset,
	})
}

// GetPost 返回单篇文章（含密文正文，前端解密）。
func (h *BlogHandlers) GetPost(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	var p struct {
		ID            int64  `json:"id"`
		Slug          string `json:"slug"`
		Title         string `json:"title"`
		Excerpt       string `json:"excerpt"`
		ContentCipher string `json:"content_cipher"`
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
		TGFileID      string `json:"tg_file_id,omitempty"`
		TGMessageID   int    `json:"tg_message_id,omitempty"`
		TGSynced      bool   `json:"tg_synced"`
		EffectPreset  string `json:"effect_preset,omitempty"`
		EffectCSS     string `json:"effect_css,omitempty"`
		EffectJS      string `json:"effect_js,omitempty"`
	}
	row := h.DB.QueryRow(`SELECT id, slug, title, excerpt, content_cipher, published, view_count, created_at, updated_at, published_at, category_id, like_count, tg_file_id, tg_message_id, tg_synced, effect_preset, effect_css, effect_js FROM posts WHERE slug = ? AND published = 1`, slug)
	var catID sql.NullInt64
	var tgFileID, tgMessageID sql.NullInt64
	var tgSynced sql.NullInt64
	var effectPreset, effectCSS, effectJS string
	if err := row.Scan(&p.ID, &p.Slug, &p.Title, &p.Excerpt, &p.ContentCipher, &p.Published, &p.ViewCount, &p.CreatedAt, &p.UpdatedAt, &p.PublishedAt, &catID, &p.LikeCount, &tgFileID, &tgMessageID, &tgSynced, &effectPreset, &effectCSS, &effectJS); err != nil {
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
	if tgFileID.Valid {
		p.TGFileID = fmt.Sprintf("%d", tgFileID.Int64)
	}
	if tgMessageID.Valid {
		p.TGMessageID = tgMessageID.Int64
	}
	if tgSynced.Valid {
		p.TGSynced = tgSynced.Int64 == 1
	}
	p.EffectPreset = effectPreset
	p.EffectCSS = effectCSS
	p.EffectJS = effectJS

	tags, _ := db.TagsOf(h.DB, p.ID)
	p.Tags = tags
	if name, slug, _ := db.CategoryOf(h.DB, p.ID); name != nil {
		p.CategoryName = *name
		p.CategorySlug = *slug
	}

	writeJSON(w, http.StatusOK, p)
}

// ViewPost 增加浏览量。
func (h *BlogHandlers) ViewPost(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	h.DB.Exec("UPDATE posts SET view_count = view_count + 1 WHERE slug = ? AND published = 1", slug)
	w.WriteHeader(http.StatusNoContent)
}

// ListTags 返回所有标签。
func (h *BlogHandlers) ListTags(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query("SELECT id, name FROM tags ORDER BY name")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	var tags []db.Tag
	for rows.Next() {
		var t db.Tag
		if err := rows.Scan(&t.ID, &t.Name); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		tags = append(tags, t)
	}
	writeJSON(w, http.StatusOK, tags)
}

// PublicStats 返回公开统计。
func (h *BlogHandlers) PublicStats(w http.ResponseWriter, r *http.Request) {
	var postCount, tagCount, categoryCount int64
	h.DB.QueryRow("SELECT COUNT(*) FROM posts WHERE published = 1").Scan(&postCount)
	h.DB.QueryRow("SELECT COUNT(*) FROM tags").Scan(&tagCount)
	h.DB.QueryRow("SELECT COUNT(*) FROM categories").Scan(&categoryCount)
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"post_count":   postCount,
		"tag_count":    tagCount,
		"category_count": categoryCount,
		"site_name":    h.Cfg.SiteName,
	})
}

// GetLike 返回点赞状态。
func (h *BlogHandlers) GetLike(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	var postID int64
	if err := h.DB.QueryRow("SELECT id FROM posts WHERE slug = ? AND published = 1", slug).Scan(&postID); err != nil {
		http.Error(w, "文章不存在", http.StatusNotFound)
		return
	}
	var likeCount int
	h.DB.QueryRow("SELECT like_count FROM posts WHERE id = ?", postID).Scan(&likeCount)
	writeJSON(w, http.StatusOK, LikeResult{LikeCount: likeCount, Liked: false})
}

// ToggleLike 切换点赞（fp_hash + ip_hash 幂等）。
func (h *BlogHandlers) ToggleLike(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	var postID int64
	if err := h.DB.QueryRow("SELECT id FROM posts WHERE slug = ? AND published = 1", slug).Scan(&postID); err != nil {
		http.Error(w, "文章不存在", http.StatusNotFound)
		return
	}
	fpHash := r.URL.Query().Get("fp")
	ipHash := r.URL.Query().Get("ip")
	if fpHash == "" {
		fpHash = "anonymous"
	}
	if ipHash == "" {
		ipHash = "0.0.0.0"
	}

	tx, _ := h.DB.Begin()
	var existing int
	tx.QueryRow("SELECT COUNT(*) FROM post_likes WHERE post_id = ? AND fp_hash = ?", postID, fpHash).Scan(&existing)
	if existing > 0 {
		tx.Rollback()
		var likeCount int
		h.DB.QueryRow("SELECT like_count FROM posts WHERE id = ?", postID).Scan(&likeCount)
		writeJSON(w, http.StatusOK, LikeResult{LikeCount: likeCount, Liked: true})
		return
	}
	tx.Exec("INSERT INTO post_likes (post_id, fp_hash, ip_hash) VALUES (?, ?, ?)", postID, fpHash, ipHash)
	tx.Exec("UPDATE posts SET like_count = like_count + 1 WHERE id = ?", postID)
	tx.Commit()
	var likeCount int
	h.DB.QueryRow("SELECT like_count FROM posts WHERE id = ?", postID).Scan(&likeCount)
	writeJSON(w, http.StatusOK, LikeResult{LikeCount: likeCount, Liked: true})
}

// ListCategories 返回所有分类。
func (h *BlogHandlers) ListCategories(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query("SELECT id, name, slug, created_at FROM categories ORDER BY name")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	var cats []db.Category
	for rows.Next() {
		var c db.Category
		if err := rows.Scan(&c.ID, &c.Name, &c.Slug, &c.CreatedAt); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		cats = append(cats, c)
	}
	writeJSON(w, http.StatusOK, cats)
}

// Archive 按月归档。
func (h *BlogHandlers) Archive(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query(`SELECT substr(published_at, 1, 7) AS month, COUNT(*) AS cnt FROM posts WHERE published = 1 GROUP BY month ORDER BY month DESC`)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	type archiveItem struct {
		Month string `json:"month"`
		Count int    `json:"count"`
	}
	var items []archiveItem
	for rows.Next() {
		var a archiveItem
		if err := rows.Scan(&a.Month, &a.Count); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		items = append(items, a)
	}
	writeJSON(w, http.StatusOK, items)
}

// RSS 返回 RSS 2.0 Feed。
func (h *BlogHandlers) RSS(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query(`SELECT slug, title, excerpt, COALESCE(published_at, created_at) FROM posts WHERE published = 1 ORDER BY COALESCE(published_at, created_at) DESC LIMIT 50`)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	type item struct {
		Slug, Title, Excerpt, PubDate string
	}
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.Slug, &it.Title, &it.Excerpt, &it.PubDate); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		items = append(items, it)
	}

	now := time.Now().Format(time.RFC1123Z)
	w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
	fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0">
<channel>
<title>%s</title>
<link>%s</link>
<description>%s</description>
<lastBuildDate>%s</lastBuildDate>
`, escapeXML(h.Cfg.SiteName), escapeXML(h.Cfg.PublicBaseURL), escapeXML(h.Cfg.SiteName), now)
	for _, it := range items {
		fmt.Fprintf(w, `
<item>
<title>%s</title>
<link>%s/post.html?slug=%s</link>
<guid>%s/post.html?slug=%s</guid>
<description>%s</description>
<pubDate>%s</pubDate>
</item>
`, escapeXML(it.Title), escapeXML(h.Cfg.PublicBaseURL), url.QueryEscape(it.Slug), escapeXML(h.Cfg.PublicBaseURL), url.QueryEscape(it.Slug), escapeXML(it.Excerpt), it.PubDate)
	}
	fmt.Fprintf(w, `</channel>
</rss>`)
}

func escapeXML(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	s = strings.ReplaceAll(s, `"`, "&quot;")
	s = strings.ReplaceAll(s, "'", "&apos;")
	return s
}
