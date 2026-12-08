package handlers

import (
	"database/sql"
	"encoding/hex"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"blog-backend-go/crypto"
	"blog-backend-go/markdown"
	"blog-backend-go/settings"
)

// 文章列表共用列（与 Rust common.rs COLS 一致）。
const postCols = "p.id, p.slug, p.title, p.excerpt, p.published, p.view_count, p.like_count, p.created_at, p.updated_at, p.published_at"

const perPageDefault = 9

// PostSummary 文章摘要（JSON 形状 = Rust models::PostSummary）。
type PostSummary struct {
	ID           int64    `json:"id"`
	Slug         string   `json:"slug"`
	Title        string   `json:"title"`
	Excerpt      string   `json:"excerpt"`
	Tags         []string `json:"tags"`
	Published    bool     `json:"published"`
	ViewCount    int64    `json:"view_count"`
	LikeCount    int64    `json:"like_count"`
	CreatedAt    string   `json:"created_at"`
	UpdatedAt    string   `json:"updated_at"`
	PublishedAt  *string  `json:"published_at"`
	Category     *string  `json:"category"`
	CategorySlug *string  `json:"category_slug"`
}

// PostFull 文章详情（扁平 summary + 正文 + 特效）。
type PostFull struct {
	PostSummary
	ContentMD    string `json:"content_md"`
	ContentHTML  string `json:"content_html"`
	EffectPreset string `json:"effect_preset"`
	EffectCSS    string `json:"effect_css"`
	EffectJS     string `json:"effect_js"`
}

// PostListResponse GET /api/posts 响应。
type PostListResponse struct {
	Posts      []PostSummary `json:"posts"`
	Total      int64         `json:"total"`
	Page       int64         `json:"page"`
	PerPage    int64         `json:"per_page"`
	NextCursor *string       `json:"next_cursor,omitempty"`
}

// postRow 列表查询的数据库行。
type postRow struct {
	ID          int64
	Slug        string
	Title       string
	Excerpt     string
	Published   int64
	ViewCount   int64
	LikeCount   int64
	CreatedAt   string
	UpdatedAt   string
	PublishedAt sql.NullString
}

func scanPostRow(sc interface{ Scan(...any) error }) (postRow, error) {
	var r postRow
	err := sc.Scan(&r.ID, &r.Slug, &r.Title, &r.Excerpt, &r.Published, &r.ViewCount, &r.LikeCount, &r.CreatedAt, &r.UpdatedAt, &r.PublishedAt)
	return r, err
}

func (r postRow) summary(tags []string, category, categorySlug *string) PostSummary {
	if tags == nil {
		tags = []string{}
	}
	var pub *string
	if r.PublishedAt.Valid {
		v := r.PublishedAt.String
		pub = &v
	}
	return PostSummary{
		ID:           r.ID,
		Slug:         r.Slug,
		Title:        r.Title,
		Excerpt:      r.Excerpt,
		Tags:         tags,
		Published:    r.Published != 0,
		ViewCount:    r.ViewCount,
		LikeCount:    r.LikeCount,
		CreatedAt:    r.CreatedAt,
		UpdatedAt:    r.UpdatedAt,
		PublishedAt:  pub,
		Category:     category,
		CategorySlug: categorySlug,
	}
}

// rowsToSummaries 批量补齐标签/分类（无 N+1）。
func (h *Handler) rowsToSummaries(rows []postRow) ([]PostSummary, error) {
	ids := make([]int64, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	tagMap, err := h.tagsOfMany(ids)
	if err != nil {
		return nil, err
	}
	catMap, err := h.categoriesOfMany(ids)
	if err != nil {
		return nil, err
	}
	out := make([]PostSummary, 0, len(rows))
	for _, r := range rows {
		tags := tagMap[r.ID]
		if tags == nil {
			tags = []string{}
		}
		cat := catMap[r.ID]
		out = append(out, r.summary(tags, cat[0], cat[1]))
	}
	return out, nil
}

// ---------- 元数据 ----------

// Health GET /api/health
func (h *Handler) Health(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Blog-Backend", "go")
	s := settings.Load(h.DB, settings.Fallbacks{SiteName: h.Cfg.SiteName, SiteAccent: h.Cfg.SiteAccent})
	writeJSON(w, http.StatusOK, map[string]any{
		"status":    "ok",
		"service":   "blog-backend",
		"backend":   "go",
		"version":   "0.1.0",
		"site_name": s.SiteName,
		"accent":    s.SiteAccent,
		"socials":   s.Socials,
		"profile": map[string]string{
			"name":       s.ProfileName,
			"bio":        s.ProfileBio,
			"avatar_url": s.ProfileAvatar,
		},
	})
}

// ListTags GET /api/tags —— 标签 + 文章数
func (h *Handler) ListTags(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query(`SELECT t.name, COUNT(pt.post_id) AS n
		FROM tags t JOIN post_tags pt ON pt.tag_id = t.id
		JOIN posts p ON p.id = pt.post_id AND p.published = 1
		GROUP BY t.id ORDER BY n DESC, t.name`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	type tagCount struct {
		Name  string `json:"name"`
		Count int64  `json:"count"`
	}
	tags := []tagCount{}
	for rows.Next() {
		var tc tagCount
		if err := rows.Scan(&tc.Name, &tc.Count); err != nil {
			dbErr(w, err)
			return
		}
		tags = append(tags, tc)
	}
	writeJSON(w, http.StatusOK, map[string]any{"tags": tags})
}

// Archive GET /api/archive —— 按月归档（DESC）
func (h *Handler) Archive(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query(`SELECT substr(published_at, 1, 7) AS m, COUNT(*) AS n
		FROM posts WHERE published = 1 AND published_at IS NOT NULL
		GROUP BY m ORDER BY m DESC`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	type monthCount struct {
		Month string `json:"month"`
		Count int64  `json:"count"`
	}
	months := []monthCount{}
	for rows.Next() {
		var m sql.NullString
		var n int64
		if err := rows.Scan(&m, &n); err != nil {
			dbErr(w, err)
			return
		}
		if m.Valid {
			months = append(months, monthCount{Month: m.String, Count: n})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"months": months})
}

// ListCategories GET /api/categories —— 公开分类列表（带文章数）
func (h *Handler) ListCategories(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query(`SELECT c.name, c.slug, COUNT(p.id) AS n
		FROM categories c LEFT JOIN posts p ON p.category_id = c.id AND p.published = 1
		GROUP BY c.id ORDER BY n DESC, c.name`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	type catCount struct {
		Name  string `json:"name"`
		Slug  string `json:"slug"`
		Count int64  `json:"count"`
	}
	cats := []catCount{}
	for rows.Next() {
		var c catCount
		if err := rows.Scan(&c.Name, &c.Slug, &c.Count); err != nil {
			dbErr(w, err)
			return
		}
		cats = append(cats, c)
	}
	writeJSON(w, http.StatusOK, map[string]any{"categories": cats})
}

// PublicStats GET /api/stats —— 抽屉统计（公开，仅计数）
func (h *Handler) PublicStats(w http.ResponseWriter, r *http.Request) {
	var posts, tags, cats int64
	if err := h.DB.QueryRow("SELECT COUNT(*) FROM posts WHERE published = 1").Scan(&posts); err != nil {
		dbErr(w, err)
		return
	}
	if err := h.DB.QueryRow(`SELECT COUNT(DISTINCT t.id) FROM tags t
		JOIN post_tags pt ON pt.tag_id = t.id
		JOIN posts p ON p.id = pt.post_id AND p.published = 1`).Scan(&tags); err != nil {
		dbErr(w, err)
		return
	}
	if err := h.DB.QueryRow("SELECT COUNT(*) FROM categories").Scan(&cats); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]int64{"posts": posts, "tags": tags, "categories": cats})
}

// ---------- 文章 ----------

// bindVar 查询绑定值（字符串或整数）。
type bindVar struct {
	s     string
	i     int64
	isStr bool
}

func sv(s string) bindVar { return bindVar{s: s, isStr: true} }
func iv(i int64) bindVar  { return bindVar{i: i} }

// ListPosts GET /api/posts —— keyset 游标 + 排序/过滤（照 Rust posts.rs）。
func (h *Handler) ListPosts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	sort := strings.TrimSpace(q.Get("sort"))
	if sort == "" {
		sort = "latest"
	}
	if sort != "latest" && sort != "oldest" && sort != "hot" {
		writeErr(w, http.StatusBadRequest, "sort 只支持 latest|oldest|hot")
		return
	}
	perPage := int64(perPageDefault)
	if v := q.Get("per_page"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			perPage = n
		}
	}
	perPage = clamp(perPage, 1, 30)

	keyExpr := "COALESCE(p.published_at, p.created_at)"
	hotExpr := "(p.view_count + p.like_count * 5)"
	orderSQL := keyExpr + " DESC, p.id DESC"
	keyDirAsc := false
	switch sort {
	case "oldest":
		orderSQL = keyExpr + " ASC, p.id ASC"
		keyDirAsc = true
	case "hot":
		orderSQL = hotExpr + " DESC, p.id DESC"
	}

	var binds []bindVar
	wheres := []string{"p.published = 1"}

	if sq := strings.TrimSpace(q.Get("q")); sq != "" {
		ftsIDs := h.ftsSearch(sq)
		if h.Cfg.FTSEnabled && len(ftsIDs) <= 5000 {
			if len(ftsIDs) == 0 {
				wheres = append(wheres, "0 = 1")
			} else {
				ph := make([]string, len(ftsIDs))
				for i, id := range ftsIDs {
					ph[i] = "?"
					binds = append(binds, iv(id))
				}
				wheres = append(wheres, "p.id IN ("+strings.Join(ph, ",")+")")
			}
		} else {
			wheres = append(wheres, "(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%')")
			binds = append(binds, sv(sq), sv(sq))
		}
	}
	if tag := strings.TrimSpace(q.Get("tag")); tag != "" {
		wheres = append(wheres, "EXISTS (SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id = p.id AND t.name = ?)")
		binds = append(binds, sv(tag))
	}
	if cat := strings.TrimSpace(q.Get("category")); cat != "" {
		wheres = append(wheres, "EXISTS (SELECT 1 FROM categories c WHERE c.id = p.category_id AND c.slug = ?)")
		binds = append(binds, sv(cat))
	}
	if month := strings.TrimSpace(q.Get("month")); month != "" {
		if len(month) != 7 {
			writeErr(w, http.StatusBadRequest, "month 需要 YYYY-MM 形式")
			return
		}
		for i := 0; i < 7; i++ {
			b := month[i]
			if (i == 4 && b != '-') || (i != 4 && (b < '0' || b > '9')) {
				writeErr(w, http.StatusBadRequest, "month 需要 YYYY-MM 形式")
				return
			}
		}
		wheres = append(wheres, "substr(p.published_at, 1, 7) = ?")
		binds = append(binds, sv(month))
	}

	baseWhere := strings.Join(wheres, " AND ")
	baseBindCount := len(binds)

	cursorMode := false
	if cur := strings.TrimSpace(q.Get("cursor")); cur != "" {
		raw, err := hex.DecodeString(cur)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "非法游标")
			return
		}
		text := string(raw)
		// Rust: rsplit_once('|') —— 按最后一个 | 切
		idx := strings.LastIndex(text, "|")
		if idx < 0 {
			writeErr(w, http.StatusBadRequest, "非法游标")
			return
		}
		k, idS := text[:idx], text[idx+1:]
		lastID, err := strconv.ParseInt(idS, 10, 64)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "非法游标")
			return
		}
		cmp := "<"
		if keyDirAsc {
			cmp = ">"
		}
		if sort == "hot" {
			score, err := strconv.ParseInt(k, 10, 64)
			if err != nil {
				writeErr(w, http.StatusBadRequest, "非法游标")
				return
			}
			wheres = append(wheres, fmt.Sprintf("(%s %s ? OR (%s = ? AND p.id %s ?))", hotExpr, cmp, hotExpr, cmp))
			binds = append(binds, iv(score), iv(score), iv(lastID))
		} else {
			wheres = append(wheres, fmt.Sprintf("(%s %s ? OR (%s = ? AND p.id %s ?))", keyExpr, cmp, keyExpr, cmp))
			binds = append(binds, sv(k), sv(k), iv(lastID))
		}
		cursorMode = true
	}
	whereSQL := strings.Join(wheres, " AND ")

	var total int64
	if err := h.DB.QueryRow("SELECT COUNT(*) FROM posts p WHERE "+baseWhere, bindsToAny(binds[:baseBindCount])...).Scan(&total); err != nil {
		dbErr(w, err)
		return
	}

	page := int64(1)
	if v := q.Get("page"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			page = n
		}
	}
	page = clamp(page, 1, 10000)

	listSQL := ""
	args := bindsToAny(binds)
	if cursorMode {
		listSQL = "SELECT " + postCols + " FROM posts p WHERE " + whereSQL + " ORDER BY " + orderSQL + " LIMIT ?"
		args = append(args, perPage+1)
	} else {
		offset := (page - 1) * perPage
		listSQL = "SELECT " + postCols + " FROM posts p WHERE " + whereSQL + " ORDER BY " + orderSQL + " LIMIT ? OFFSET " + strconv.FormatInt(offset, 10)
		args = append(args, perPage+1)
	}
	rows, err := h.DB.Query(listSQL, args...)
	if err != nil {
		dbErr(w, err)
		return
	}
	var list []postRow
	for rows.Next() {
		r, err := scanPostRow(rows)
		if err != nil {
			rows.Close()
			dbErr(w, err)
			return
		}
		list = append(list, r)
	}
	rows.Close()
	hasMore := int64(len(list)) > perPage
	if hasMore {
		list = list[:perPage]
	}
	var nextCursor *string
	if hasMore && len(list) > 0 {
		c := makeCursor(sort, list[len(list)-1])
		nextCursor = &c
	}
	posts, err := h.rowsToSummaries(list)
	if err != nil {
		dbErr(w, err)
		return
	}
	if posts == nil {
		posts = []PostSummary{}
	}
	writeJSON(w, http.StatusOK, PostListResponse{Posts: posts, Total: total, Page: page, PerPage: perPage, NextCursor: nextCursor})
}

// makeCursor 由最后一行生成不透明游标 hex("<key>|<id>")。
func makeCursor(sort string, row postRow) string {
	key := ""
	if sort == "hot" {
		key = strconv.FormatInt(row.ViewCount+row.LikeCount*5, 10)
	} else if row.PublishedAt.Valid {
		key = row.PublishedAt.String
	} else {
		key = row.CreatedAt
	}
	return hex.EncodeToString([]byte(fmt.Sprintf("%s|%d", key, row.ID)))
}

// GetPost GET /api/posts/{slug} —— 仅已发布。
func (h *Handler) GetPost(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	row, ok := h.fetchPostBySlug(slug, true)
	if !ok {
		notFound(w)
		return
	}
	tags, err := h.tagsOfMany([]int64{row.ID})
	if err != nil {
		dbErr(w, err)
		return
	}
	catMap, err := h.categoriesOfMany([]int64{row.ID})
	if err != nil {
		dbErr(w, err)
		return
	}
	contentMD := ""
	var cipher []byte
	if err := h.DB.QueryRow("SELECT content_cipher FROM posts WHERE id = ?", row.ID).Scan(&cipher); err == nil && len(cipher) > 0 {
		decrypted, err := crypto.DecryptStr(crypto.PostKey(h.MasterKey), cipher)
		if err != nil {
			serverErr(w, err)
			return
		}
		contentMD = decrypted
	}
	contentHTML := markdown.Render(contentMD)
	tagList := tags[row.ID]
	if tagList == nil {
		tagList = []string{}
	}
	cat := catMap[row.ID]
	preset, css, js := h.effectsOf(row.ID)
	full := PostFull{
		PostSummary:  row.summary(tagList, cat[0], cat[1]),
		ContentMD:    contentMD,
		ContentHTML:  contentHTML,
		EffectPreset: preset,
		EffectCSS:    css,
		EffectJS:     js,
	}
	writeJSON(w, http.StatusOK, full)
}

// ViewPost POST /api/posts/{slug}/view —— 浏览量 +1。
func (h *Handler) ViewPost(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	res, err := h.DB.Exec("UPDATE posts SET view_count = view_count + 1 WHERE slug = ? AND published = 1", slug)
	if err != nil {
		dbErr(w, err)
		return
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		notFound(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---------- 点赞 ----------

// likeSalt惰性生成点赞盐（16B hex，只存 meta）。
func (h *Handler) likeSalt() (string, error) {
	var v string
	err := h.DB.QueryRow("SELECT value FROM meta WHERE key = 'like_salt'").Scan(&v)
	if err == nil {
		return v, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	buf := make([]byte, 16)
	if _, err := readRandom(buf); err != nil {
		return "", err
	}
	salt := hex.EncodeToString(buf)
	if _, err := h.DB.Exec("INSERT INTO meta (key, value) VALUES ('like_salt', ?) ON CONFLICT(key) DO NOTHING", salt); err != nil {
		return "", err
	}
	if err := h.DB.QueryRow("SELECT value FROM meta WHERE key = 'like_salt'").Scan(&v); err != nil {
		return "", err
	}
	return v, nil
}

func hashWithSalt(salt, kind, raw string) string {
	return crypto.SHA256Hex([]byte(kind + ":" + salt + ":" + raw))
}

func validFingerprint(fp string) bool {
	fp = strings.TrimSpace(fp)
	if len(fp) < 16 || len(fp) > 128 {
		return false
	}
	for i := 0; i < len(fp); i++ {
		b := fp[i]
		if b < 0x21 || b > 0x7e || b == '|' {
			return false
		}
	}
	return true
}

// GetLike GET /api/posts/{slug}/like —— 点赞数 +（带 fp 时）liked 状态。
func (h *Handler) GetLike(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	var postID int64
	if err := h.DB.QueryRow("SELECT id FROM posts WHERE slug = ? AND published = 1", slug).Scan(&postID); err != nil {
		if err == sql.ErrNoRows {
			notFound(w)
			return
		}
		dbErr(w, err)
		return
	}
	var count int64
	if err := h.DB.QueryRow("SELECT like_count FROM posts WHERE id = ?", postID).Scan(&count); err != nil {
		dbErr(w, err)
		return
	}
	liked := false
	if fp := strings.TrimSpace(r.URL.Query().Get("fp")); fp != "" && validFingerprint(fp) {
		salt, err := h.likeSalt()
		if err != nil {
			dbErr(w, err)
			return
		}
		fpHash := hashWithSalt(salt, "fp", fp)
		var n int64
		if err := h.DB.QueryRow("SELECT COUNT(*) FROM post_likes WHERE post_id = ? AND fp_hash = ?", postID, fpHash).Scan(&n); err != nil {
			dbErr(w, err)
			return
		}
		liked = n > 0
	}
	writeJSON(w, http.StatusOK, map[string]any{"count": count, "liked": liked})
}

// ToggleLike POST /api/posts/{slug}/like —— 切换点赞（幂等，双重去重）。
func (h *Handler) ToggleLike(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	var input struct {
		Fingerprint string `json:"fingerprint"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	fingerprint := strings.TrimSpace(input.Fingerprint)
	if !validFingerprint(fingerprint) {
		writeErr(w, http.StatusBadRequest, "指纹格式非法")
		return
	}
	var postID int64
	if err := h.DB.QueryRow("SELECT id FROM posts WHERE slug = ? AND published = 1", slug).Scan(&postID); err != nil {
		if err == sql.ErrNoRows {
			notFound(w)
			return
		}
		dbErr(w, err)
		return
	}
	salt, err := h.likeSalt()
	if err != nil {
		dbErr(w, err)
		return
	}
	fpHash := hashWithSalt(salt, "fp", fingerprint)
	ipHash := hashWithSalt(salt, "ip", clientIP(r))

	// 1) 同 (post, fp) 已存在 → 取消点赞
	var one int
	err = h.DB.QueryRow("SELECT 1 FROM post_likes WHERE post_id = ? AND fp_hash = ? LIMIT 1", postID, fpHash).Scan(&one)
	if err == nil {
		if _, err := h.DB.Exec("DELETE FROM post_likes WHERE post_id = ? AND fp_hash = ?", postID, fpHash); err != nil {
			dbErr(w, err)
			return
		}
		if _, err := h.DB.Exec("UPDATE posts SET like_count = MAX(like_count - 1, 0) WHERE id = ?", postID); err != nil {
			dbErr(w, err)
			return
		}
		var count int64
		if err := h.DB.QueryRow("SELECT like_count FROM posts WHERE id = ?", postID).Scan(&count); err != nil {
			dbErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"count": count, "liked": false})
		return
	}
	if err != sql.ErrNoRows {
		dbErr(w, err)
		return
	}

	// 2) 同 post 同 IP 30 天内已有点赞 → 拒绝
	var ipDup int64
	if err := h.DB.QueryRow("SELECT COUNT(*) FROM post_likes WHERE post_id = ? AND ip_hash = ? AND created_at > datetime('now', '-30 days')", postID, ipHash).Scan(&ipDup); err != nil {
		dbErr(w, err)
		return
	}
	if ipDup > 0 {
		writeErr(w, http.StatusTooManyRequests, "尝试过于频繁，请稍后再试")
		return
	}

	// 3) 同 IP 10 分钟内 20 次封顶
	var recent int64
	if err := h.DB.QueryRow("SELECT COUNT(*) FROM post_likes WHERE ip_hash = ? AND created_at > datetime('now', '-10 minutes')", ipHash).Scan(&recent); err != nil {
		dbErr(w, err)
		return
	}
	if recent >= 20 {
		writeErr(w, http.StatusTooManyRequests, "尝试过于频繁，请稍后再试")
		return
	}

	// 并发兜底：INSERT OR IGNORE 命中才 +1
	res, err := h.DB.Exec("INSERT OR IGNORE INTO post_likes (post_id, fp_hash, ip_hash) VALUES (?, ?, ?)", postID, fpHash, ipHash)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 1 {
		if _, err := h.DB.Exec("UPDATE posts SET like_count = like_count + 1 WHERE id = ?", postID); err != nil {
			dbErr(w, err)
			return
		}
	}
	var count int64
	if err := h.DB.QueryRow("SELECT like_count FROM posts WHERE id = ?", postID).Scan(&count); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"count": count, "liked": true})
}

// ---------- RSS ----------

// RSS GET /rss.xml —— 最近 20 篇。
func (h *Handler) RSS(w http.ResponseWriter, r *http.Request) {
	rows, err := h.DB.Query("SELECT " + postCols + " FROM posts p WHERE p.published = 1 ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.id DESC LIMIT 20")
	if err != nil {
		dbErr(w, err)
		return
	}
	var list []postRow
	for rows.Next() {
		row, err := scanPostRow(rows)
		if err != nil {
			rows.Close()
			dbErr(w, err)
			return
		}
		list = append(list, row)
	}
	rows.Close()
	posts, err := h.rowsToSummaries(list)
	if err != nil {
		dbErr(w, err)
		return
	}
	base := h.Cfg.PublicBaseURL
	siteName := settings.Load(h.DB, settings.Fallbacks{SiteName: h.Cfg.SiteName, SiteAccent: h.Cfg.SiteAccent}).SiteName
	var items strings.Builder
	for _, p := range posts {
		dateSrc := p.CreatedAt
		if p.PublishedAt != nil {
			dateSrc = *p.PublishedAt
		}
		link := base + "/post.html?slug=" + xmlEscape(p.Slug)
		items.WriteString("<item><title>" + xmlEscape(p.Title) + "</title><link>" + link +
			"</link><guid isPermaLink=\"true\">" + link + "</guid><pubDate>" +
			xmlEscape(rfc822(dateSrc)) + "</pubDate><description>" + xmlEscape(p.Excerpt) + "</description></item>\n")
	}
	body := "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" +
		"<rss version=\"2.0\"><channel>\n" +
		"<title>" + xmlEscape(siteName) + "</title>\n" +
		"<link>" + xmlEscape(base) + "</link>\n" +
		"<description>自托管博客</description>\n" +
		items.String() + "</channel></rss>"
	w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(body))
}

// rfc822 SQLite datetime → RFC-822（按 UTC 解释；失败原样返回）。
func rfc822(dt string) string {
	t, err := time.Parse("2006-01-02 15:04:05", dt)
	if err != nil {
		return dt
	}
	return t.UTC().Format("Mon, 02 Jan 2006 15:04:05 GMT")
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "\"", "&quot;", "'", "&apos;")
	return r.Replace(s)
}

// ---------- 内部辅助 ----------

func clamp(v, lo, hi int64) int64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func bindsToAny(binds []bindVar) []any {
	out := make([]any, len(binds))
	for i, b := range binds {
		if b.isStr {
			out[i] = b.s
		} else {
			out[i] = b.i
		}
	}
	return out
}

// fetchPostBySlug 取一行文章。
func (h *Handler) fetchPostBySlug(slug string, publishedOnly bool) (postRow, bool) {
	sqlText := "SELECT " + postCols + " FROM posts p WHERE p.slug = ?"
	if publishedOnly {
		sqlText += " AND p.published = 1"
	}
	row := h.DB.QueryRow(sqlText, slug)
	r, err := scanPostRow(row)
	if err != nil {
		return postRow{}, false
	}
	return r, true
}

// effectsOf 读取文章特效三元组。
func (h *Handler) effectsOf(postID int64) (string, string, string) {
	var preset, css, js string
	err := h.DB.QueryRow("SELECT effect_preset, effect_css, effect_js FROM posts WHERE id = ?", postID).Scan(&preset, &css, &js)
	if err != nil {
		return "", "", ""
	}
	return preset, css, js
}
