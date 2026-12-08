package handlers

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"blog-backend-go/config"
	"blog-backend-go/crypto"
	"blog-backend-go/effects"
	"blog-backend-go/markdown"
	"blog-backend-go/settings"
)

// 会话 Cookie（与 Rust auth.rs SESSION_COOKIE 一致）。
const (
	sessionCookieName = "blog_admin"
	sessionMaxAgeSecs = 60 * 60 * 24 * 7 // 7 天
)

// AdminHandlers 管理端 API（全部需要会话，除公开的 login/first-run/setup-first/passkeys/login/*）。
type AdminHandlers struct {
	*Handler
	Limiter *LoginLimiter
}

// NewAdmin 构造管理端处理器。
func NewAdmin(h *Handler) *AdminHandlers {
	return &AdminHandlers{Handler: h, Limiter: NewLoginLimiter()}
}

// sessionCookie 生成 Set-Cookie 值（token；Path=/; HttpOnly; SameSite=Lax; Max-Age=…[; Secure]）。
func (a *AdminHandlers) sessionCookie(token string) string {
	s := fmt.Sprintf("%s=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d", sessionCookieName, token, sessionMaxAgeSecs)
	if a.Cfg.CookieSecure {
		s += "; Secure"
	}
	return s
}

func (a *AdminHandlers) clearCookie() string {
	s := fmt.Sprintf("%s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0", sessionCookieName)
	if a.Cfg.CookieSecure {
		s += "; Secure"
	}
	return s
}

// RequireAuth 会话校验中间件（401 {"error":"未登录或会话已过期"}）。
func (a *AdminHandlers) RequireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(sessionCookieName)
		if err != nil || !a.sessionValid(cookie.Value) {
			writeErr(w, http.StatusUnauthorized, "未登录或会话已过期")
			return
		}
		next(w, r)
	}
}

// sessionToken 取当前请求的会话 token。
func sessionToken(r *http.Request) string {
	if c, err := r.Cookie(sessionCookieName); err == nil {
		return c.Value
	}
	return ""
}

// ---------- 登录 / 会话 ----------

// Login POST /api/admin/login
func (a *AdminHandlers) Login(w http.ResponseWriter, r *http.Request) {
	if a.Limiter.IsLimited() {
		writeErr(w, http.StatusTooManyRequests, "尝试过于频繁，请稍后再试")
		return
	}
	var input struct {
		Password string `json:"password"`
	}
	if err := decodeJSON(r, &input); err != nil {
		input.Password = ""
	}
	passwordless := a.adminPasswordlessOpen()
	ok := false
	if passwordless {
		ok = true
	} else if hash, exists := a.getMeta("admin_password_hash"); exists {
		ok = crypto.VerifyPassword(input.Password, hash)
	}
	if !ok {
		a.Limiter.RecordFailure()
		writeErr(w, http.StatusUnauthorized, "未登录或会话已过期")
		return
	}
	a.Limiter.Reset()

	buf := make([]byte, 32)
	if _, err := readRandom(buf); err != nil {
		serverErr(w, err)
		return
	}
	token := fmt.Sprintf("%x", buf)
	if _, err := a.DB.Exec("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))", token); err != nil {
		dbErr(w, err)
		return
	}
	a.DB.Exec("DELETE FROM sessions WHERE expires_at <= datetime('now')")
	w.Header().Set("Set-Cookie", a.sessionCookie(token))
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// Logout POST /api/admin/logout
func (a *AdminHandlers) Logout(w http.ResponseWriter, r *http.Request) {
	token := sessionToken(r)
	if _, err := a.DB.Exec("DELETE FROM sessions WHERE token = ?", token); err != nil {
		dbErr(w, err)
		return
	}
	w.Header().Set("Set-Cookie", a.clearCookie())
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// Me GET /api/admin/me —— 会话 + 站点设置摘要。
func (a *AdminHandlers) Me(w http.ResponseWriter, r *http.Request) {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	passwordless := a.adminPasswordlessOpen()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                 true,
		"site_name":          s.SiteName,
		"accent":             s.SiteAccent,
		"storage_mode":       s.StorageMode,
		"setup_completed":    s.SetupCompleted,
		"passwordless":       passwordless,
		"admin_password_set": !passwordless,
	})
}

// FirstRun GET /api/admin/first-run —— 登录页公开探测首次引导。
func (a *AdminHandlers) FirstRun(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "passwordless": a.adminPasswordlessOpen()})
}

// SetupFirst POST /api/admin/setup-first —— 首次进入二选一（仅无密码通道开启时）。
func (a *AdminHandlers) SetupFirst(w http.ResponseWriter, r *http.Request) {
	if !a.adminPasswordlessOpen() {
		writeErr(w, http.StatusBadRequest, "管理员密码已设置；如需修改请到「设置 → 修改密码」")
		return
	}
	var input struct {
		Mode     string  `json:"mode"`
		Password *string `json:"password"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	switch input.Mode {
	case "open":
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "passwordless": true})
	case "generate":
		password := genPassword()
		hash, err := crypto.HashPassword(password)
		if err != nil {
			serverErr(w, err)
			return
		}
		if err := a.upsertAdminPassword(hash); err != nil {
			dbErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "password": password, "passwordless": false})
	case "set":
		pw := ""
		if input.Password != nil {
			pw = strings.TrimSpace(*input.Password)
		}
		if len(pw) < 8 {
			writeErr(w, http.StatusBadRequest, "密码至少需要 8 个字符")
			return
		}
		hash, err := crypto.HashPassword(pw)
		if err != nil {
			serverErr(w, err)
			return
		}
		if err := a.upsertAdminPassword(hash); err != nil {
			dbErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "passwordless": false})
	default:
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("mode 只能是 open | generate | set（收到 %s）", input.Mode))
	}
}

const passwordAlphabet = "abcdefghijkmnpqrstuvwxyz23456789"

func genPassword() string {
	buf := make([]byte, 20)
	if _, err := readRandom(buf); err != nil {
		return "generated-password-error"
	}
	out := make([]byte, 20)
	for i, b := range buf {
		out[i] = passwordAlphabet[int(b)%len(passwordAlphabet)]
	}
	return string(out)
}

func (a *AdminHandlers) upsertAdminPassword(hash string) error {
	if err := a.setMeta("admin_password_hash", hash); err != nil {
		return err
	}
	return a.setMeta("admin_passwordless", "0")
}

// ---------- 文章 CRUD ----------

// AdminListPosts GET /api/admin/posts?q=&page=&per_page=&status=
func (a *AdminHandlers) AdminListPosts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	page := int64(1)
	if v := q.Get("page"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			page = n
		}
	}
	page = clamp(page, 1, 100000)
	perPage := int64(20)
	if v := q.Get("per_page"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			perPage = n
		}
	}
	perPage = clamp(perPage, 1, 100)
	offset := (page - 1) * perPage
	keyword := strings.TrimSpace(q.Get("q"))

	var wheres []string
	var strBinds []string
	var idBinds []int64
	switch strings.TrimSpace(q.Get("status")) {
	case "published":
		wheres = append(wheres, "p.published = 1")
	case "draft":
		wheres = append(wheres, "p.published = 0")
	}
	if keyword != "" {
		ftsIDs := a.ftsSearch(keyword)
		if a.Cfg.FTSEnabled && len(ftsIDs) <= 5000 {
			if len(ftsIDs) == 0 {
				wheres = append(wheres, "0 = 1")
			} else {
				ph := make([]string, len(ftsIDs))
				for i, id := range ftsIDs {
					ph[i] = "?"
					idBinds = append(idBinds, id)
				}
				wheres = append(wheres, "p.id IN ("+strings.Join(ph, ",")+")")
			}
		} else {
			wheres = append(wheres, "(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%')")
			strBinds = append(strBinds, keyword, keyword)
		}
	}
	whereSQL := "1 = 1"
	if len(wheres) > 0 {
		whereSQL = strings.Join(wheres, " AND ")
	}

	countArgs := make([]any, 0, len(strBinds)+len(idBinds))
	for _, s := range strBinds {
		countArgs = append(countArgs, s)
	}
	for _, id := range idBinds {
		countArgs = append(countArgs, id)
	}
	var total int64
	if err := a.DB.QueryRow("SELECT COUNT(*) FROM posts p WHERE "+whereSQL, countArgs...).Scan(&total); err != nil {
		dbErr(w, err)
		return
	}

	listArgs := append(append([]any{}, countArgs...), perPage, offset)
	rows, err := a.DB.Query("SELECT "+postCols+" FROM posts p WHERE "+whereSQL+" ORDER BY p.updated_at DESC, p.id DESC LIMIT ? OFFSET ?", listArgs...)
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
	posts, err := a.rowsToSummaries(list)
	if err != nil {
		dbErr(w, err)
		return
	}
	if posts == nil {
		posts = []PostSummary{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"posts": posts, "total": total, "page": page, "per_page": perPage})
}

// postInput 创建/更新请求体（与 Rust models::PostInput 一致，指针区分缺省）。
type postInput struct {
	Slug         *string  `json:"slug"`
	Title        string   `json:"title"`
	Excerpt      string   `json:"excerpt"`
	ContentMD    string   `json:"content_md"`
	Tags         []string `json:"tags"`
	Published    bool     `json:"published"`
	Category     *string  `json:"category"`
	EffectPreset *string  `json:"effect_preset"`
	EffectCSS    *string  `json:"effect_css"`
	EffectJS     *string  `json:"effect_js"`
}

// normalizeTags trim、去 #、去重、≤32 字、≤10 个。
func normalizeTags(tags []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(tags))
	for _, t := range tags {
		t = strings.TrimSpace(t)
		t = strings.TrimPrefix(t, "#")
		t = strings.TrimSpace(t)
		if t == "" || len([]rune(t)) > 32 {
			continue
		}
		if seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
		if len(out) == 10 {
			break
		}
	}
	return out
}

// validateSlug 小写字母/数字/单个连字符，不以连字符开头结尾，≤128。
func validateSlug(slug string) error {
	if slug == "" || len(slug) > 128 || strings.HasPrefix(slug, "-") || strings.HasSuffix(slug, "-") || strings.Contains(slug, "--") {
		return fmt.Errorf("slug 只能包含小写字母、数字和单个连字符（不以连字符开头/结尾）")
	}
	for _, c := range slug {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return fmt.Errorf("slug 只能包含小写字母、数字和单个连字符（不以连字符开头/结尾）")
		}
	}
	return nil
}

// resolveSlug 提供则校验；否则从标题生成（ASCII 化；空则 post-<unix>）。
func resolveSlug(provided *string, title string) (string, error) {
	if provided != nil {
		if s := strings.TrimSpace(*provided); s != "" {
			if err := validateSlug(s); err != nil {
				return "", err
			}
			return s, nil
		}
	}
	var sb strings.Builder
	lastDash := true
	for _, ch := range title {
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') {
			sb.WriteRune(toLower(ch))
			lastDash = false
		} else if !lastDash {
			sb.WriteByte('-')
			lastDash = true
		}
	}
	slug := strings.Trim(sb.String(), "-")
	if slug == "" {
		return fmt.Sprintf("post-%d", time.Now().Unix()), nil
	}
	runes := []rune(slug)
	if len(runes) > 128 {
		slug = string(runes[:128])
	}
	return slug, nil
}

func toLower(ch rune) rune {
	if ch >= 'A' && ch <= 'Z' {
		return ch + 32
	}
	return ch
}

// resolveCategoryID 分类名 → id（不存在则按名创建；空/nil → NULL）。
func (a *AdminHandlers) resolveCategoryID(name *string) (any, error) {
	if name == nil {
		return nil, nil
	}
	n := strings.TrimSpace(*name)
	if n == "" {
		return nil, nil
	}
	id, err := a.categoryIDByName(n)
	if err != nil {
		return nil, err
	}
	return id, nil
}

func (a *AdminHandlers) categoryIDByName(name string) (int64, error) {
	var id int64
	err := a.DB.QueryRow("SELECT id FROM categories WHERE name = ?", name).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != sql.ErrNoRows {
		return 0, err
	}
	slug := slugifyCategory(name)
	finalSlug := slug
	for i := 2; ; i++ {
		var cnt int
		if err := a.DB.QueryRow("SELECT COUNT(*) FROM categories WHERE slug = ?", finalSlug).Scan(&cnt); err != nil {
			return 0, err
		}
		if cnt == 0 {
			break
		}
		finalSlug = fmt.Sprintf("%s-%d", slug, i)
	}
	res, err := a.DB.Exec("INSERT INTO categories (name, slug) VALUES (?, ?)", name, finalSlug)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// slugifyCategory ASCII 化；全中文等退化为 cat-<fnv32>。
func slugifyCategory(name string) string {
	var sb strings.Builder
	lastDash := false
	for _, ch := range strings.ToLower(name) {
		if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') {
			sb.WriteRune(ch)
			lastDash = false
		} else if !lastDash && sb.Len() > 0 {
			sb.WriteByte('-')
			lastDash = true
		}
	}
	slug := strings.Trim(sb.String(), "-")
	if slug == "" {
		var h uint64 = 0xcbf29ce484222325
		for _, b := range []byte(name) {
			h ^= uint64(b)
			h *= 0x100000001b3
		}
		return fmt.Sprintf("cat-%08x", h&0xffffffff)
	}
	return slug
}

// syncTags 事务内同步文章标签。
func syncTags(tx *sql.Tx, postID int64, tags []string) error {
	for _, tag := range tags {
		if _, err := tx.Exec("INSERT OR IGNORE INTO tags (name) VALUES (?)", tag); err != nil {
			return err
		}
		var tagID int64
		if err := tx.QueryRow("SELECT id FROM tags WHERE name = ?", tag).Scan(&tagID); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)", postID, tagID); err != nil {
			return err
		}
	}
	return nil
}

// AdminCreatePost POST /api/admin/posts → 201 {ok,id,slug}
func (a *AdminHandlers) AdminCreatePost(w http.ResponseWriter, r *http.Request) {
	var input postInput
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		writeErr(w, http.StatusBadRequest, "标题不能为空")
		return
	}
	slug, err := resolveSlug(input.Slug, title)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	tags := normalizeTags(input.Tags)
	cipher, err := crypto.EncryptStr(crypto.PostKey(a.MasterKey), input.ContentMD)
	if err != nil {
		serverErr(w, err)
		return
	}
	categoryID, err := a.resolveCategoryID(input.Category)
	if err != nil {
		dbErr(w, err)
		return
	}
	preset, errMsg := effects.ValidatePreset(input.EffectPreset)
	if errMsg != "" {
		writeErr(w, http.StatusBadRequest, errMsg)
		return
	}
	css, errMsg := effects.ScopeCSS(input.EffectCSS)
	if errMsg != "" {
		writeErr(w, http.StatusBadRequest, errMsg)
		return
	}
	js, errMsg := effects.ValidateJS(input.EffectJS)
	if errMsg != "" {
		writeErr(w, http.StatusBadRequest, errMsg)
		return
	}

	published := 0
	if input.Published {
		published = 1
	}
	tx, err := a.DB.Begin()
	if err != nil {
		dbErr(w, err)
		return
	}
	res, err := tx.Exec(`INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at, category_id, effect_preset, effect_css, effect_js)
		VALUES (?, ?, ?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END, ?, ?, ?, ?)`,
		slug, title, strings.TrimSpace(input.Excerpt), cipher, published, published, categoryID, preset, css, js)
	if err != nil {
		tx.Rollback()
		if strings.Contains(strings.ToLower(err.Error()), "unique") && strings.Contains(strings.ToLower(err.Error()), "slug") {
			writeErr(w, http.StatusConflict, "slug 已被占用，请换一个")
			return
		}
		dbErr(w, err)
		return
	}
	postID, _ := res.LastInsertId()
	if err := syncTags(tx, postID, tags); err != nil {
		tx.Rollback()
		dbErr(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		dbErr(w, err)
		return
	}
	a.ftsUpsert(postID, title, strings.TrimSpace(input.Excerpt), input.ContentMD)
	// TG 镜像（best-effort）：Go 版暂不实现（存储迁移 TODO）
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "id": postID, "slug": slug})
}

// AdminGetPost GET /api/admin/posts/{id} —— 单篇完整文章（含草稿）。
func (a *AdminHandlers) AdminGetPost(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	row, ok := a.fetchPostByID(id)
	if !ok {
		notFound(w)
		return
	}
	a.writePostFull(w, row)
}

// AdminUpdatePost PUT /api/admin/posts/{id} → {ok,slug}
func (a *AdminHandlers) AdminUpdatePost(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	var input postInput
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		writeErr(w, http.StatusBadRequest, "标题不能为空")
		return
	}
	var oldSlug string
	var oldPublished int64
	err = a.DB.QueryRow("SELECT slug, published FROM posts WHERE id = ?", id).Scan(&oldSlug, &oldPublished)
	if err == sql.ErrNoRows {
		notFound(w)
		return
	}
	if err != nil {
		dbErr(w, err)
		return
	}
	slug := oldSlug
	if input.Slug != nil {
		if s := strings.TrimSpace(*input.Slug); s != "" {
			if err := validateSlug(s); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			slug = s
		}
	}
	tags := normalizeTags(input.Tags)
	var categoryID any
	if input.Category != nil {
		categoryID, err = a.resolveCategoryID(input.Category)
		if err != nil {
			dbErr(w, err)
			return
		}
	}
	preset, errMsg := effects.ValidatePreset(input.EffectPreset)
	if errMsg != "" {
		writeErr(w, http.StatusBadRequest, errMsg)
		return
	}
	css, errMsg := effects.ScopeCSS(input.EffectCSS)
	if errMsg != "" {
		writeErr(w, http.StatusBadRequest, errMsg)
		return
	}
	js, errMsg := effects.ValidateJS(input.EffectJS)
	if errMsg != "" {
		writeErr(w, http.StatusBadRequest, errMsg)
		return
	}
	cipher, err := crypto.EncryptStr(crypto.PostKey(a.MasterKey), input.ContentMD)
	if err != nil {
		serverErr(w, err)
		return
	}
	published := 0
	if input.Published {
		published = 1
	}
	publishNow := 0
	if input.Published && oldPublished == 0 {
		publishNow = 1
	}

	tx, err := a.DB.Begin()
	if err != nil {
		dbErr(w, err)
		return
	}
	_, err = tx.Exec(`UPDATE posts SET
		slug = ?, title = ?, excerpt = ?, content_cipher = ?,
		published = ?, updated_at = datetime('now'),
		published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END,
		effect_preset = ?, effect_css = ?, effect_js = ?
		WHERE id = ?`,
		slug, title, strings.TrimSpace(input.Excerpt), cipher, published, publishNow, preset, css, js, id)
	if err != nil {
		tx.Rollback()
		if strings.Contains(strings.ToLower(err.Error()), "unique") && strings.Contains(strings.ToLower(err.Error()), "slug") {
			writeErr(w, http.StatusConflict, "slug 已被占用，请换一个")
			return
		}
		dbErr(w, err)
		return
	}
	if input.Category != nil {
		if _, err := tx.Exec("UPDATE posts SET category_id = ? WHERE id = ?", categoryID, id); err != nil {
			tx.Rollback()
			dbErr(w, err)
			return
		}
	}
	if _, err := tx.Exec("DELETE FROM post_tags WHERE post_id = ?", id); err != nil {
		tx.Rollback()
		dbErr(w, err)
		return
	}
	if err := syncTags(tx, id, tags); err != nil {
		tx.Rollback()
		dbErr(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		dbErr(w, err)
		return
	}
	a.ftsUpsert(id, title, strings.TrimSpace(input.Excerpt), input.ContentMD)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "slug": slug})
}

// AdminDeletePost DELETE /api/admin/posts/{id}
func (a *AdminHandlers) AdminDeletePost(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	// TG 清理（Go 版暂不实现：storage TODO）
	res, err := a.DB.Exec("DELETE FROM posts WHERE id = ?", id)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		notFound(w)
		return
	}
	a.ftsDelete(id)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// TogglePublish POST /api/admin/posts/{id}/toggle-publish
func (a *AdminHandlers) TogglePublish(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	var published int64
	err = a.DB.QueryRow("SELECT published FROM posts WHERE id = ?", id).Scan(&published)
	if err == sql.ErrNoRows {
		notFound(w)
		return
	}
	if err != nil {
		dbErr(w, err)
		return
	}
	newValue := int64(0)
	if published == 0 {
		newValue = 1
	}
	if _, err := a.DB.Exec(`UPDATE posts SET published = ?, updated_at = datetime('now'),
		published_at = CASE WHEN ? = 1 AND published_at IS NULL THEN datetime('now') ELSE published_at END
		WHERE id = ?`, newValue, newValue, id); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "published": newValue == 1})
}

// AdminPreview POST /api/admin/preview
func (a *AdminHandlers) AdminPreview(w http.ResponseWriter, r *http.Request) {
	var input struct {
		ContentMD string `json:"content_md"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"html": markdown.Render(input.ContentMD)})
}

// ---------- 统计 / 密码 / 分类 ----------

// AdminStats GET /api/admin/stats
func (a *AdminHandlers) AdminStats(w http.ResponseWriter, r *http.Request) {
	var total, published, totalViews, tagCount, totalLikes int64
	if err := a.DB.QueryRow("SELECT COUNT(*) FROM posts").Scan(&total); err != nil {
		dbErr(w, err)
		return
	}
	if err := a.DB.QueryRow("SELECT COUNT(*) FROM posts WHERE published = 1").Scan(&published); err != nil {
		dbErr(w, err)
		return
	}
	if err := a.DB.QueryRow("SELECT COALESCE(SUM(view_count), 0) FROM posts").Scan(&totalViews); err != nil {
		dbErr(w, err)
		return
	}
	if err := a.DB.QueryRow("SELECT COUNT(*) FROM tags").Scan(&tagCount); err != nil {
		dbErr(w, err)
		return
	}
	if err := a.DB.QueryRow("SELECT COALESCE(SUM(like_count), 0) FROM posts").Scan(&totalLikes); err != nil {
		dbErr(w, err)
		return
	}
	rows, err := a.DB.Query("SELECT " + postCols + " FROM posts p ORDER BY p.updated_at DESC, p.id DESC LIMIT 5")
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
	recent, err := a.rowsToSummaries(list)
	if err != nil {
		dbErr(w, err)
		return
	}
	if recent == nil {
		recent = []PostSummary{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"total_posts": total,
		"published":   published,
		"drafts":      total - published,
		"total_views": totalViews,
		"total_likes": totalLikes,
		"tag_count":   tagCount,
		"recent":      recent,
	})
}

// ChangePassword POST /api/admin/password —— 修改密码并吊销其它会话。
func (a *AdminHandlers) ChangePassword(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Current string `json:"current"`
		Next    string `json:"next"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if len(input.Next) < 8 {
		writeErr(w, http.StatusBadRequest, "新密码至少 8 个字符")
		return
	}
	hash, exists := a.getMeta("admin_password_hash")
	ok := exists && crypto.VerifyPassword(input.Current, hash)
	if !ok {
		writeErr(w, http.StatusBadRequest, "当前密码不正确")
		return
	}
	newHash, err := crypto.HashPassword(input.Next)
	if err != nil {
		serverErr(w, err)
		return
	}
	if err := a.setMeta("admin_password_hash", newHash); err != nil {
		dbErr(w, err)
		return
	}
	if _, err := a.DB.Exec("DELETE FROM sessions WHERE token != ?", sessionToken(r)); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// AdminListCategories GET /api/admin/categories
func (a *AdminHandlers) AdminListCategories(w http.ResponseWriter, r *http.Request) {
	rows, err := a.DB.Query(`SELECT c.id, c.name, c.slug, COUNT(p.id) AS n, c.created_at
		FROM categories c LEFT JOIN posts p ON p.category_id = c.id
		GROUP BY c.id ORDER BY n DESC, c.name`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	type cat struct {
		ID        int64  `json:"id"`
		Name      string `json:"name"`
		Slug      string `json:"slug"`
		Count     int64  `json:"count"`
		CreatedAt string `json:"created_at"`
	}
	cats := []cat{}
	for rows.Next() {
		var c cat
		if err := rows.Scan(&c.ID, &c.Name, &c.Slug, &c.Count, &c.CreatedAt); err != nil {
			dbErr(w, err)
			return
		}
		cats = append(cats, c)
	}
	writeJSON(w, http.StatusOK, map[string]any{"categories": cats})
}

// AdminCreateCategory POST /api/admin/categories → {ok,id}
func (a *AdminHandlers) AdminCreateCategory(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || len([]rune(name)) > 64 {
		writeErr(w, http.StatusBadRequest, "分类名不能为空且不超过 64 字符")
		return
	}
	id, err := a.categoryIDByName(name)
	if err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}

// AdminRenameCategory PUT /api/admin/categories/{id} —— 重命名（slug 不变）。
func (a *AdminHandlers) AdminRenameCategory(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || len([]rune(name)) > 64 {
		writeErr(w, http.StatusBadRequest, "分类名不能为空且不超过 64 字符")
		return
	}
	res, err := a.DB.Exec("UPDATE categories SET name = ? WHERE id = ?", name, id)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			writeErr(w, http.StatusConflict, "同名分类已存在")
			return
		}
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		notFound(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// AdminDeleteCategory DELETE /api/admin/categories/{id}
func (a *AdminHandlers) AdminDeleteCategory(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	res, err := a.DB.Exec("DELETE FROM categories WHERE id = ?", id)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		notFound(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---------- 设置 ----------

// AdminSettingsGet GET /api/admin/settings → view
func (a *AdminHandlers) AdminSettingsGet(w http.ResponseWriter, r *http.Request) {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	writeJSON(w, http.StatusOK, settings.View(s))
}

// AdminSettingsPut PUT /api/admin/settings → view
func (a *AdminHandlers) AdminSettingsPut(w http.ResponseWriter, r *http.Request) {
	var input settings.UpdateSiteInput
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	s, err := settings.Apply(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent}, input)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, settings.View(s))
}

// TestTelegram POST /api/admin/settings/test-telegram —— getMe/getChat 只读探测。
func (a *AdminHandlers) TestTelegram(w http.ResponseWriter, r *http.Request) {
	var input struct {
		TGBotToken *string `json:"tgBotToken"`
		TGChatID   *string `json:"tgChatId"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	token := s.TGBotToken
	if input.TGBotToken != nil {
		if t := strings.TrimSpace(*input.TGBotToken); t != "" {
			token = t
		}
	}
	chatID := s.TGChatID
	if input.TGChatID != nil {
		if c := strings.TrimSpace(*input.TGChatID); c != "" {
			chatID = c
		}
	}
	if token == "" || chatID == "" {
		writeErr(w, http.StatusBadRequest, "请填写 Bot Token 和 Chat ID")
		return
	}
	bot, chat, err := tgProbe(token, chatID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "bot": bot, "chat": chat})
}

// tgProbe getMe + getChat（只读，不发消息）。
func tgProbe(token, chatID string) (string, string, error) {
	me, err := tgCall(token, "getMe", nil)
	if err != nil {
		return "", "", err
	}
	username, _ := me["username"].(string)
	chat, err := tgCall(token, "getChat", map[string]string{"chat_id": chatID})
	if err != nil {
		return "", "", err
	}
	title := ""
	for _, k := range []string{"title", "username", "first_name"} {
		if v, ok := chat[k].(string); ok && v != "" {
			title = v
			break
		}
	}
	if title == "" {
		title = chatID
	}
	return username, title, nil
}

// tgCall 调 Telegram Bot API（POST JSON；10s 超时）。
func tgCall(token, method string, params map[string]string) (map[string]any, error) {
	body, _ := json.Marshal(params)
	if params == nil {
		body = []byte("{}")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	endpoint := "https://api.telegram.org/bot" + token + "/" + method
	resp, err := client.Post(endpoint, "application/json", strings.NewReader(string(body)))
	if err != nil {
		return nil, fmt.Errorf("Telegram 错误：%v", err)
	}
	defer resp.Body.Close()
	var payload struct {
		OK          bool           `json:"ok"`
		Description string         `json:"description"`
		Result      map[string]any `json:"result"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, fmt.Errorf("Telegram 错误：响应解析失败")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || !payload.OK {
		desc := payload.Description
		if desc == "" {
			desc = "unknown error"
		}
		return nil, fmt.Errorf("Telegram 错误：%s", desc)
	}
	if payload.Result == nil {
		payload.Result = map[string]any{}
	}
	return payload.Result, nil
}

// ---------- 占位端点（GET 形状完整；变异待实现） ----------

// notImplemented 501 占位（前端 try/catch 显示 message）。
func notImplemented(w http.ResponseWriter, feature string) {
	writeErr(w, http.StatusNotImplemented, "Go 版待实现："+feature)
}

// TgProxyGet GET /api/admin/tg-proxy —— 环境 + 当前代理 + Xray 就位状态。
func (a *AdminHandlers) TgProxyGet(w http.ResponseWriter, r *http.Request) {
	proxyObj := map[string]any{"mode": "none"}
	if raw, ok := a.getMeta("tg_proxy"); ok {
		var parsed map[string]any
		if err := json.Unmarshal([]byte(raw), &parsed); err == nil {
			if mode, _ := parsed["mode"].(string); mode != "" {
				proxyObj = parsed
			}
		}
	}
	xrayBin := "/usr/local/bin/xray"
	helper := xrayHelperPath()
	writeJSON(w, http.StatusOK, map[string]any{
		"network":    a.Cfg.TGNetwork,
		"direct_env": a.Cfg.TGDirect,
		"proxy":      proxyObj,
		"xray": map[string]any{
			"installed":      fileExists(xrayBin),
			"helper":         helper,
			"helper_present": fileExists(helper),
		},
	})
}

// TgProxyPut / Delete / Probe —— TODO（TG 代理）。
func (a *AdminHandlers) TgProxyPut(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "Telegram 代理配置")
}
func (a *AdminHandlers) TgProxyDelete(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "Telegram 代理配置")
}
func (a *AdminHandlers) TgProxyProbe(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "Telegram 代理探测")
}

// XrayInstall / Uninstall —— TODO（Xray）。
func (a *AdminHandlers) XrayInstall(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "Xray 安装")
}
func (a *AdminHandlers) XrayUninstall(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "Xray 卸载")
}

// StorageStats GET /api/admin/storage/stats —— 存储概览。
func (a *AdminHandlers) StorageStats(w http.ResponseWriter, r *http.Request) {
	var diskMedia, tgMedia, mediaBytes int64
	if err := a.DB.QueryRow(`SELECT
		COALESCE(SUM(CASE WHEN storage = 'disk' THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN storage = 'telegram' THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(size), 0)
		FROM media`).Scan(&diskMedia, &tgMedia, &mediaBytes); err != nil {
		dbErr(w, err)
		return
	}
	var posts, postsSynced int64
	if err := a.DB.QueryRow("SELECT COUNT(*) FROM posts").Scan(&posts); err != nil {
		dbErr(w, err)
		return
	}
	if err := a.DB.QueryRow("SELECT COUNT(*) FROM posts WHERE tg_synced = 1").Scan(&postsSynced); err != nil {
		dbErr(w, err)
		return
	}
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	// 缓存目录占用（仅一级文件，与 Rust 一致）
	var cacheBytes int64
	if entries, err := os.ReadDir(cacheDir(a.Cfg)); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				if info, err := e.Info(); err == nil {
					cacheBytes += info.Size()
				}
			}
		}
	}
	total, free, hasSpace := diskSpace(uploadRoot(a.Cfg))
	var totalOut, freeOut any
	if hasSpace {
		totalOut, freeOut = total, free
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"storage_mode":      s.StorageMode,
		"tg_configured":     s.TGBotToken != "" && s.TGChatID != "",
		"disk_media":        diskMedia,
		"tg_media":          tgMedia,
		"media_bytes":       mediaBytes,
		"posts":             posts,
		"posts_synced":      postsSynced,
		"cache_bytes":       cacheBytes,
		"cache_cap_bytes":   cacheCapBytes(a.Cfg),
		"disk_total_bytes":  totalOut,
		"disk_free_bytes":   freeOut,
	})
}

// StorageJobs GET /api/admin/storage/jobs —— 最近 10 个迁移任务。
func (a *AdminHandlers) StorageJobs(w http.ResponseWriter, r *http.Request) {
	rows, err := a.DB.Query(`SELECT id, kind, direction, status, total, done, failed, skipped, bytes_done, bytes_total, last_error, created_at, updated_at
		FROM migration_jobs ORDER BY id DESC LIMIT 10`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	jobs := []map[string]any{}
	for rows.Next() {
		var id, total, done, failed, skipped, bytesDone, bytesTotal int64
		var kind, direction, status, createdAt, updatedAt string
		var lastError sql.NullString
		if err := rows.Scan(&id, &kind, &direction, &status, &total, &done, &failed, &skipped, &bytesDone, &bytesTotal, &lastError, &createdAt, &updatedAt); err != nil {
			dbErr(w, err)
			return
		}
		var le any
		if lastError.Valid {
			le = lastError.String
		} else {
			le = nil
		}
		jobs = append(jobs, map[string]any{
			"id": id, "kind": kind, "direction": direction, "status": status,
			"total": total, "done": done, "failed": failed, "skipped": skipped,
			"bytes_done": bytesDone, "bytes_total": bytesTotal,
			"last_error": le, "created_at": createdAt, "updated_at": updatedAt,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"jobs": jobs})
}

// StorageCancelJob POST /api/admin/storage/jobs/{id}/cancel —— 请求取消运行中任务。
func (a *AdminHandlers) StorageCancelJob(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "任务不在运行中（或已结束）")
		return
	}
	res, err := a.DB.Exec("UPDATE migration_jobs SET status = 'cancelled', updated_at = datetime('now') WHERE id = ? AND status = 'running'", id)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusBadRequest, "任务不在运行中（或已结束）")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// StoragePreflight / Migrate —— TODO（存储迁移）。
func (a *AdminHandlers) StoragePreflight(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "存储迁移预检")
}
func (a *AdminHandlers) StorageMigrate(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "存储迁移")
}

// DomainGet GET /api/admin/domain —— {settings, result, helper}。
func (a *AdminHandlers) DomainGet(w http.ResponseWriter, r *http.Request) {
	ds := defaultDomainSettings()
	if raw, ok := a.getMeta("domain_config"); ok && raw != "" {
		ds = domainFromJSON([]byte(raw))
	}
	var result any
	if data, err := os.ReadFile(filepath.Join(domainStateDir(a.Cfg), "domain-result.json")); err == nil {
		var v any
		if json.Unmarshal(data, &v) == nil {
			result = v
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"settings": ds,
		"result":   result,
		"helper":   domainHelperPath(),
	})
}

// DomainPut / Preview / Apply —— TODO（域名申请）。
func (a *AdminHandlers) DomainPut(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "域名配置保存")
}
func (a *AdminHandlers) DomainPreview(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "域名配置预览")
}
func (a *AdminHandlers) DomainApply(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "域名配置应用")
}

// Upload POST /api/admin/uploads —— TODO（媒体上传）。
func (a *AdminHandlers) Upload(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "媒体上传")
}

// MediaGet GET /api/media/{name} —— 磁盘模式解密回源；TG 模式待实现。
func (a *AdminHandlers) MediaGet(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	idx := strings.LastIndex(name, ".")
	if idx <= 0 {
		notFound(w)
		return
	}
	sha := name[:idx]
	if len(sha) != 64 {
		notFound(w)
		return
	}
	var contentType, storageMode, ref string
	var size int64
	err := a.DB.QueryRow("SELECT content_type, storage, ref, size FROM media WHERE sha256 = ?", sha).
		Scan(&contentType, &storageMode, &ref, &size)
	if err == sql.ErrNoRows {
		notFound(w)
		return
	}
	if err != nil {
		dbErr(w, err)
		return
	}
	if storageMode != "disk" {
		notImplemented(w, "TG 存储媒体回源")
		return
	}
	path := filepath.Join(uploadRoot(a.Cfg), ref)
	data, err := os.ReadFile(path)
	if err != nil {
		writeErr(w, http.StatusGone, "资源已丢失（密文文件缺失）")
		return
	}
	plain, err := crypto.Decrypt(crypto.MediaKey(a.MasterKey), data)
	if err != nil {
		serverErr(w, err)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	etag := `"` + sha + `"`
	w.Header().Set("ETag", etag)
	if match := r.Header.Get("If-None-Match"); match != "" && strings.Contains(match, sha) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	w.Write(plain)
}

// PasskeysList GET /api/admin/passkeys —— {ok,keys,count}。
func (a *AdminHandlers) PasskeysList(w http.ResponseWriter, r *http.Request) {
	rows, err := a.DB.Query("SELECT credential_id, label, created_at FROM webauthn_credentials ORDER BY created_at, credential_id")
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	keys := []map[string]string{}
	for rows.Next() {
		var id, label, createdAt string
		if err := rows.Scan(&id, &label, &createdAt); err != nil {
			dbErr(w, err)
			return
		}
		keys = append(keys, map[string]string{"id": id, "label": label, "created_at": createdAt})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "keys": keys, "count": len(keys)})
}

// PasskeyRegisterStart/Finish —— TODO（WebAuthn 真实实现）。
func (a *AdminHandlers) PasskeyRegisterStart(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "安全密钥注册")
}
func (a *AdminHandlers) PasskeyRegisterFinish(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "安全密钥注册")
}

// PasskeyLoginStart / Finish —— TODO（WebAuthn 真实实现）。
func (a *AdminHandlers) PasskeyLoginStart(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "安全密钥登录")
}
func (a *AdminHandlers) PasskeyLoginFinish(w http.ResponseWriter, r *http.Request) {
	notImplemented(w, "安全密钥登录")
}

// PasskeyDelete DELETE /api/admin/passkeys/{credential_id}
func (a *AdminHandlers) PasskeyDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("credential_id"))
	// base64url 且解码后 ≥8 字节（与 Rust b64u_decode 检查一致）
	if b, err := base64.RawURLEncoding.DecodeString(id); err != nil || len(b) < 8 {
		writeErr(w, http.StatusBadRequest, "安全密钥 id 不正确")
		return
	}
	res, err := a.DB.Exec("DELETE FROM webauthn_credentials WHERE credential_id = ?", id)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusBadRequest, "没有找到这枚安全密钥（可能已被删除）")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---------- 内部辅助 ----------

// fetchPostByID 按 id 取一行（含草稿）。
func (a *AdminHandlers) fetchPostByID(id int64) (postRow, bool) {
	row := a.DB.QueryRow("SELECT "+postCols+" FROM posts p WHERE p.id = ?", id)
	r, err := scanPostRow(row)
	if err != nil {
		return postRow{}, false
	}
	return r, true
}

// writePostFull 组装并写出 PostFull（解密正文 + 渲染 HTML + 特效）。
func (a *AdminHandlers) writePostFull(w http.ResponseWriter, row postRow) {
	tags, err := a.tagsOfMany([]int64{row.ID})
	if err != nil {
		dbErr(w, err)
		return
	}
	catMap, err := a.categoriesOfMany([]int64{row.ID})
	if err != nil {
		dbErr(w, err)
		return
	}
	contentMD := ""
	var cipher []byte
	if err := a.DB.QueryRow("SELECT content_cipher FROM posts WHERE id = ?", row.ID).Scan(&cipher); err == nil && len(cipher) > 0 {
		if dec, err := crypto.DecryptStr(crypto.PostKey(a.MasterKey), cipher); err == nil {
			contentMD = dec
		}
	}
	tagList := tags[row.ID]
	if tagList == nil {
		tagList = []string{}
	}
	cat := catMap[row.ID]
	preset, css, js := a.effectsOf(row.ID)
	writeJSON(w, http.StatusOK, PostFull{
		PostSummary:  row.summary(tagList, cat[0], cat[1]),
		ContentMD:    contentMD,
		ContentHTML:  markdown.Render(contentMD),
		EffectPreset: preset,
		EffectCSS:    css,
		EffectJS:     js,
	})
}

// xrayHelperPath Xray 助手路径（XRAY_HELPER 环境覆盖）。
func xrayHelperPath() string {
	if v := strings.TrimSpace(os.Getenv("XRAY_HELPER")); v != "" {
		return v
	}
	return "/usr/local/bin/blog-xray-apply"
}

// domainHelperPath 域名助手路径（DOMAIN_HELPER 环境覆盖）。
func domainHelperPath() string {
	if v := strings.TrimSpace(os.Getenv("DOMAIN_HELPER")); v != "" {
		return v
	}
	return "/usr/local/bin/blog-domain-apply"
}

// domainStateDir 域名状态目录（DOMAIN_DIR 环境覆盖；否则 upload_dir 父目录）。
func domainStateDir(cfg *config.Config) string {
	if v := strings.TrimSpace(os.Getenv("DOMAIN_DIR")); v != "" {
		return v
	}
	parent := filepath.Dir(filepath.Clean(cfg.UploadDir))
	if parent == "" || parent == "." {
		return "/var/lib/blog"
	}
	return parent
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// domainSettings 域名配置（camelCase JSON，存 meta.domain_config）。
type domainSettings struct {
	Mode         string         `json:"mode"`
	UserHost     string         `json:"userHost"`
	AdminHost    string         `json:"adminHost"`
	CDN          string         `json:"cdn"`
	CDNName      string         `json:"cdnName"`
	SSLMode      string         `json:"sslMode"`
	CFHTTPPort   uint16         `json:"cfHttpPort"`
	CFHTTPSPort  uint16         `json:"cfHttpsPort"`
	RealIPHeader string        `json:"realIpHeader"`
	CFOnly       bool          `json:"cfOnly"`
	AdminOrigin  *originConfig `json:"adminOrigin"`
}

type originConfig struct {
	CDN          string  `json:"cdn"`
	CDNName      string  `json:"cdnName"`
	SSLMode      string  `json:"sslMode"`
	CFHTTPPort   uint16  `json:"cfHttpPort"`
	CFHTTPSPort  uint16  `json:"cfHttpsPort"`
	RealIPHeader string `json:"realIpHeader"`
	CFOnly       bool   `json:"cfOnly"`
}

func defaultDomainSettings() domainSettings {
	return domainSettings{
		Mode:         "domain",
		CDN:          "none",
		SSLMode:      "auto",
		CFHTTPPort:   80,
		CFHTTPSPort:  443,
		RealIPHeader: "cf-connecting-ip",
	}
}

// domainFromJSON 解析 meta.domain_config（缺键用默认值，与 serde default 一致）。
func domainFromJSON(raw []byte) domainSettings {
	out := defaultDomainSettings()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return out // 坏 JSON → Rust unwrap_or_default
	}
	var d domainSettings
	_ = json.Unmarshal(raw, &d)
	if _, ok := m["mode"]; ok {
		out.Mode = d.Mode
	}
	if _, ok := m["userHost"]; ok {
		out.UserHost = d.UserHost
	}
	if _, ok := m["adminHost"]; ok {
		out.AdminHost = d.AdminHost
	}
	if _, ok := m["cdn"]; ok {
		out.CDN = d.CDN
	}
	if _, ok := m["cdnName"]; ok {
		out.CDNName = d.CDNName
	}
	if _, ok := m["sslMode"]; ok {
		out.SSLMode = d.SSLMode
	}
	if _, ok := m["cfHttpPort"]; ok {
		out.CFHTTPPort = d.CFHTTPPort
	}
	if _, ok := m["cfHttpsPort"]; ok {
		out.CFHTTPSPort = d.CFHTTPSPort
	}
	if _, ok := m["realIpHeader"]; ok {
		out.RealIPHeader = d.RealIPHeader
	}
	if _, ok := m["cfOnly"]; ok {
		out.CFOnly = d.CFOnly
	}
	if _, ok := m["adminOrigin"]; ok {
		out.AdminOrigin = d.AdminOrigin
	}
	return out
}

// uploadRoot 上传根目录。
func uploadRoot(cfg *config.Config) string {
	return cfg.UploadDir
}

// cacheDir 缓存目录（<upload_dir>/cache，与 Rust storage::cache_dir 一致）。
func cacheDir(cfg *config.Config) string {
	return filepath.Join(cfg.UploadDir, "cache")
}

// diskSpace 解析 `df -B1 <path>`：返回 (总量, 可用)；失败返回 ok=false。
// 与 Rust storage::disk_space 一致（取最后一行的第 2/4 列）。
func diskSpace(path string) (total, free int64, ok bool) {
	out, err := exec.Command("df", "-B1", path).Output()
	if err != nil {
		return 0, 0, false
	}
	text := string(out)
	lines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	if len(lines) == 0 {
		return 0, 0, false
	}
	cols := strings.Fields(lines[len(lines)-1])
	if len(cols) < 4 {
		return 0, 0, false
	}
	t, err1 := strconv.ParseInt(cols[1], 10, 64)
	f, err2 := strconv.ParseInt(cols[3], 10, 64)
	if err1 != nil || err2 != nil {
		return 0, 0, false
	}
	return t, f, true
}

// EvictCacheToCap 把缓存目录裁剪到上限以内（按 mtime 从旧到新删除）。
// 对应 Rust storage::evict_cache_to_cap（启动时调用）。
func EvictCacheToCap(cfg *config.Config) {
	capBytes := cacheCapBytes(cfg)
	dir := cacheDir(cfg)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type file struct {
		path  string
		size  int64
		mtime time.Time
	}
	var files []file
	var total int64
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		files = append(files, file{path: filepath.Join(dir, e.Name()), size: info.Size(), mtime: info.ModTime()})
		total += info.Size()
	}
	if total <= capBytes {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mtime.Before(files[j].mtime) })
	for _, f := range files {
		if total <= capBytes {
			break
		}
		if err := os.Remove(f.path); err == nil {
			total -= f.size
		}
	}
}

// cacheCapBytes 缓存上限（与 Rust storage::cache_cap_bytes 一致）：
// 显式 BLOG_CACHE_MAX_MB → clamp 16..4096 MB；
// 否则磁盘总量 /20（5%）clamp 16MB..1GB；检测失败兜底 256MB。
func cacheCapBytes(cfg *config.Config) int64 {
	if v := strings.TrimSpace(os.Getenv("BLOG_CACHE_MAX_MB")); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return clamp(n, 16, 4096) * 1024 * 1024
		}
	}
	if total, _, ok := diskSpace(uploadRoot(cfg)); ok {
		return clamp(total/20, 16*1024*1024, 1024*1024*1024)
	}
	return 256 * 1024 * 1024
}
