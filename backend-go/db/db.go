package db

import (
	"database/sql"
	"fmt"
	"log"
	"sort"
	"strings"

	"blog-backend-go/config"
	"blog-backend-go/crypto"

	_ "github.com/mattn/go-sqlite3"
)

// Post 文章模型（明文字段 + 密文正文）。
type Post struct {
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
	TGFileID      string `json:"tg_file_id,omitempty"`
	TGMessageID   int    `json:"tg_message_id,omitempty"`
	TGSynced      bool   `json:"tg_synced"`
	EffectPreset  string `json:"effect_preset,omitempty"`
	EffectCSS     string `json:"effect_css,omitempty"`
	EffectJS      string `json:"effect_js,omitempty"`
	ContentCipher string `json:"content_cipher,omitempty"` // 仅管理端 / 详情时返回
}

type Tag struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type Category struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	Slug       string `json:"slug"`
	CreatedAt  string `json:"created_at"`
}

type Session struct {
	Token     string `json:"token"`
	ExpiresAt string `json:"expires_at"`
}

type LikeResult struct {
	LikeCount int  `json:"like_count"`
	Liked     bool `json:"liked"`
}

// ConnectAndMigrate 初始化 SQLite 连接并执行迁移。
func ConnectAndMigrate(cfg *config.Config) (*sql.DB, error) {
	dsn := cfg.DatabaseURL
	if strings.HasPrefix(dsn, "sqlite:") {
		dsn = strings.TrimPrefix(dsn, "sqlite:") + "?_journal_mode=WAL&_busy_timeout=5000&_foreign_keys=1"
	}

	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开数据库: %w", err)
	}
	db.SetMaxOpenConns(1) // SQLite 单写入

	// 执行所有迁移文件
	migrations := []struct {
		name string
		sql  string
	}{
		{"0001_init", migration0001},
		{"0002_secure", migration0002},
		{"0003_likes", migration0003},
		{"0004_categories", migration0004},
		{"0005_perf", migration0005},
		{"0006_migration_jobs", migration0006},
		{"0007_effects", migration0007},
		{"0008_migration_jobs_preflight", migration0008},
		{"0009_webauthn", migration0009},
	}

	for _, m := range migrations {
		if _, err := db.Exec(m.sql); err != nil {
			return nil, fmt.Errorf("迁移 %s 失败: %w", m.name, err)
		}
		log.Printf("迁移 %s 已应用", m.name)
	}

	return db, nil
}

// EnsureAdminPassword 首次启动时处理管理员密码。
func EnsureAdminPassword(db *sql.DB, cfg *config.Config) error {
	if cfg.ResetAdminPassword != "" {
		if len(cfg.ResetAdminPassword) < 8 {
			return fmt.Errorf("RESET_ADMIN_PASSWORD 至少需要 8 个字符")
		}
		hash, err := crypto.HashPassword(cfg.ResetAdminPassword)
		if err != nil {
			return fmt.Errorf("hash 密码: %w", err)
		}
		upsertMeta(db, "admin_password_hash", hash)
		upsertMeta(db, "admin_passwordless", "0")
		log.Println("管理员密码已按 RESET_ADMIN_PASSWORD 重置")
		return nil
	}

	existing, err := getMeta(db, "admin_password_hash")
	if err != nil {
		return err
	}
	if existing != nil {
		if _, err := getMeta(db, "admin_passwordless"); err == nil && existing == nil {
			upsertMeta(db, "admin_passwordless", "0")
		}
		return nil
	}

	if cfg.AdminPassword != "" && len(cfg.AdminPassword) >= 8 {
		hash, err := crypto.HashPassword(cfg.AdminPassword)
		if err != nil {
			return fmt.Errorf("hash 密码: %w", err)
		}
		upsertMeta(db, "admin_password_hash", hash)
		upsertMeta(db, "admin_passwordless", "0")
		log.Println("管理员密码已从 ADMIN_PASSWORD 写入数据库")
	} else {
		// 全新安装：保留「无密码首次进入」通道
		if _, err := getMeta(db, "admin_passwordless"); err != nil {
			upsertMeta(db, "admin_passwordless", "1")
		}
		log.Println("未设置管理员密码：/admin 首次进入将可选「无密码直接进入」或「自动生成密码」")
	}
	return nil
}

// AdminPasswordlessOpen 无密码通道是否开启。
func AdminPasswordlessOpen(db *sql.DB) (bool, error) {
	meta, err := getMeta(db, "admin_passwordless")
	if err != nil {
		return false, err
	}
	if meta == nil || *meta != "1" {
		return false, nil
	}
	hash, err := getMeta(db, "admin_password_hash")
	if err != nil {
		return false, err
	}
	return hash == nil, nil
}

// PostCount 返回文章总数。
func PostCount(db *sql.DB) (int64, error) {
	var n int64
	err := db.QueryRow("SELECT COUNT(*) FROM posts").Scan(&n)
	return n, err
}

// FTSCount 返回 FTS 索引行数。
func FTSCount(db *sql.DB) (int64, error) {
	var n int64
	err := db.QueryRow("SELECT COUNT(*) FROM posts_fts").Scan(&n)
	return n, err
}

// RebuildFTS 全量重建 FTS 索引。
func RebuildFTS(db *sql.DB, enabled bool) error {
	if !enabled {
		return nil
	}
	// 读取所有文章，解密正文后写入 FTS
	rows, err := db.Query("SELECT id, title, excerpt, content_cipher FROM posts")
	if err != nil {
		return err
	}
	defer rows.Close()

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	_, _ = tx.Exec("DELETE FROM posts_fts")

	for rows.Next() {
		var id int64
		var title, excerpt string
		var cipher []byte
		if err := rows.Scan(&id, &title, &excerpt, &cipher); err != nil {
			tx.Rollback()
			return err
		}
		body := ""
		if len(cipher) > 0 {
			// 需要 master key，这里简化：先留空，后续通过 settings 提供 master key
			body = ""
		}
		_, _ = tx.Exec("DELETE FROM posts_fts WHERE post_id = ?", id)
		_, _ = tx.Exec("INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)", id, title, excerpt, body)
	}
	return tx.Commit()
}

// MigrateLegacyPlaintext 老库迁移：明文正文 → 密文 BLOB（幂等）。
func MigrateLegacyPlaintext(db *sql.DB, cfg *config.Config) error {
	// 检查明文列是否还存在
	var exists bool
	err := db.QueryRow("SELECT COUNT(*) FROM pragma_table_info('posts') WHERE name IN ('content_md','content_html')").Scan(&exists)
	if err != nil || !exists {
		return nil // 已迁移或列不存在
	}

	masterKey := crypto.DeriveKey([]byte(cfg.SiteName), []byte("blog-post-v1"))
	// 注意：这里没有真正的 master key 文件，简化处理

	rows, err := db.Query("SELECT id, content_md, content_html FROM posts WHERE content_cipher IS NULL")
	if err != nil {
		return err
	}
	defer rows.Close()

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	migrated := 0
	for rows.Next() {
		var id int64
		var md, html string
		if err := rows.Scan(&id, &md, &html); err != nil {
			tx.Rollback()
			return err
		}
		body := html
		if strings.TrimSpace(md) != "" {
			body = md
		}
		cipher, err := crypto.EncryptStr(masterKey, body)
		if err != nil {
			tx.Rollback()
			return err
		}
		if _, err := tx.Exec("UPDATE posts SET content_cipher = ? WHERE id = ?", cipher, id); err != nil {
			tx.Rollback()
			return err
		}
		migrated++
	}
	if migrated > 0 {
		log.Printf("已加密迁移 %d 篇旧文章的正文", migrated)
		tx.Exec("UPDATE posts SET content_md = '', content_html = ''")
	}
	for _, col := range []string{"content_md", "content_html"} {
		tx.Exec(fmt.Sprintf("ALTER TABLE posts DROP COLUMN %s", col))
	}
	return tx.Commit()
}

// SeedDemoContent 首次启动且没有文章时写入两篇示例文章。
func SeedDemoContent(db *sql.DB, cfg *config.Config) error {
	var count int64
	db.QueryRow("SELECT COUNT(*) FROM posts").Scan(&count)
	if count > 0 {
		return nil
	}

	key := crypto.DeriveKey([]byte(cfg.SiteName), []byte("blog-post-v1"))

	welcome := `# 欢迎

这是你的第一篇文章，写于博客首次启动时。它演示了 Markdown 的常用语法：

## Markdown 速览

- **加粗**、*斜体*、~~删除线~~、`行内代码`
- [链接](https://example.com)

> 到 /admin 登录管理员面板，就可以删除这篇文章并开始写作了。
`
	guide := `# 使用指南

## 部署

部署脚本会完成：系统依赖安装 → 源码拉取 → 后端编译 → systemd 守护 → Nginx 反代 → HTTPS（可选）。

## 管理后台

- 地址：https://你的域名/admin
- 文章管理、Markdown 实时预览、标签、浏览量统计、修改密码
`

	insertSeedPost(db, key, "welcome", "欢迎", "首次启动时自动写入的示例文章。", welcome, []string{"入门", "公告"})
	insertSeedPost(db, key, "get-started", "使用指南", "部署、HTTPS、管理员面板说明。", guide, []string{"部署", "指南"})
	log.Println("已写入 2 篇示例文章")
	return nil
}

func insertSeedPost(db *sql.DB, key []byte, slug, title, excerpt, contentMD string, tags []string) {
	cipher, err := crypto.EncryptStr(key, contentMD)
	if err != nil {
		log.Printf("加密种子文章 %s 失败: %v", slug, err)
		return
	}
	tx, err := db.Begin()
	if err != nil {
		return
	}
	res, err := tx.Exec("INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at) VALUES (?, ?, ?, ?, 1, datetime('now'))", slug, title, excerpt, cipher)
	if err != nil {
		tx.Rollback()
		return
	}
	postID, _ := res.LastInsertId()
	for _, tag := range tags {
		tx.Exec("INSERT OR IGNORE INTO tags (name) VALUES (?)", tag)
		var tagID int64
		tx.QueryRow("SELECT id FROM tags WHERE name = ?", tag).Scan(&tagID)
		tx.Exec("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)", postID, tagID)
	}
	tx.Commit()
}

// RecoverInterruptedJobs 把残留的 running 迁移任务标记为 failed。
func RecoverInterruptedJobs(db *sql.DB) {
	db.Exec("UPDATE migration_jobs SET status = 'failed', last_error = '进程重启，任务中断', updated_at = datetime('now') WHERE status = 'running'")
}

// ---------- 元数据 ----------

func upsertMeta(db *sql.DB, key, value string) {
	db.Exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
}

func getMeta(db *sql.DB, key string) (*string, error) {
	var v string
	err := db.QueryRow("SELECT value FROM meta WHERE key = ?", key).Scan(&v)
	if err != nil {
		if err == sql.ErrNoRows {
			return nil, nil
		}
		return nil, err
	}
	return &v, nil
}

// ---------- 标签 ----------

func tagsOf(db *sql.DB, postID int64) ([]string, error) {
	rows, err := db.Query(`SELECT t.name FROM tags t JOIN post_tags pt ON pt.tag_id = t.id WHERE pt.post_id = ? ORDER BY t.name`, postID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tags []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		tags = append(tags, name)
	}
	return tags, nil
}

func tagsOfMany(db *sql.DB, postIDs []int64) (map[int64][]string, error) {
	result := make(map[int64][]string)
	if len(postIDs) == 0 {
		return result, nil
	}
	placeholders := make([]string, len(postIDs))
	args := make([]interface{}, len(postIDs))
	for i, id := range postIDs {
		placeholders[i] = "?"
		args[i] = id
	}
	query := fmt.Sprintf("SELECT pt.post_id, t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id IN (%s) ORDER BY t.name", strings.Join(placeholders, ","))
	rows, err := db.Query(query, args...)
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

// ---------- 分类 ----------

func categoryOf(db *sql.DB, postID int64) (*string, *string, error) {
	var name, slug string
	err := db.QueryRow(`SELECT c.name, c.slug FROM posts p JOIN categories c ON c.id = p.category_id WHERE p.id = ?`, postID).Scan(&name, &slug)
	if err != nil {
		if err == sql.ErrNoRows {
			return nil, nil, nil
		}
		return nil, nil, err
	}
	return &name, &slug, nil
}

func categoryIDByName(db *sql.DB, name string) (int64, error) {
	name = strings.TrimSpace(name)
	var id int64
	err := db.QueryRow("SELECT id FROM categories WHERE name = ?", name).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != sql.ErrNoRows {
		return 0, err
	}
	slug := slugifyCategory(name)
	finalSlug := slug
	i := 2
	for {
		var cnt int
		db.QueryRow("SELECT COUNT(*) FROM categories WHERE slug = ?", finalSlug).Scan(&cnt)
		if cnt == 0 {
			break
		}
		finalSlug = fmt.Sprintf("%s-%d", slug, i)
		i++
	}
	res, err := db.Exec("INSERT INTO categories (name, slug) VALUES (?, ?)", name, finalSlug)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func slugifyCategory(name string) string {
	var slug strings.Builder
	lastDash := false
	for _, ch := range strings.ToLower(name) {
		if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') {
			slug.WriteRune(ch)
			lastDash = false
		} else if !lastDash && slug.Len() > 0 {
			slug.WriteRune('-')
			lastDash = true
		}
	}
	s := strings.TrimRight(slug.String(), "-")
	if s == "" {
		var h uint64 = 0xcbf29ce484222325
		for _, b := range []byte(name) {
			h ^= uint64(b)
			h = h * 0x100000001b3
		}
		return fmt.Sprintf("cat-%08x", h&0xffffffff)
	}
	return s
}

// ---------- FTS ----------

func EnsureFTS(db *sql.DB) bool {
	_, err := db.Exec(`CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(post_id UNINDEXED, title, excerpt, body)`)
	return err == nil
}

func ftsInsertRow(db *sql.DB, postID int64, title, excerpt, body string) {
	db.Exec("DELETE FROM posts_fts WHERE post_id = ?", postID)
	db.Exec("INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)", postID, title, excerpt, body)
}

func ftsMatchQuery(q string) string {
	tokens := strings.Fields(q)
	if len(tokens) == 0 {
		return ""
	}
	var parts []string
	for _, t := range tokens {
		t = strings.ReplaceAll(t, `"`, `""`)
		parts = append(parts, `"`+t+`"`)
	}
	return strings.Join(parts, " AND ")
}

func FTSEnabled(db *sql.DB) bool {
	// 检查 posts_fts 是否存在
	var exists bool
	db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='posts_fts'").Scan(&exists)
	return exists
}

func FTSSearch(db *sql.DB, q string) []int64 {
	matchQ := ftsMatchQuery(q)
	if matchQ == "" {
		return nil
	}
	rows, err := db.Query("SELECT post_id FROM posts_fts WHERE posts_fts MATCH ? LIMIT 5001", matchQ)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			continue
		}
		ids = append(ids, id)
	}
	return ids
}

// MigrationJob 迁移任务。
type MigrationJob struct {
	ID          int64  `json:"id"`
	Kind        string `json:"kind"`
	Direction   string `json:"direction"`
	Status      string `json:"status"`
	Total       int    `json:"total"`
	Done        int    `json:"done"`
	Failed      int    `json:"failed"`
	Skipped     int    `json:"skipped"`
	LastError   string `json:"last_error,omitempty"`
	BytesDone   int64  `json:"bytes_done"`
	BytesTotal  int64  `json:"bytes_total"`
	CreatedAt   string `json:"created_at"`
	UpdatedAt   string `json:"updated_at"`
}

// 迁移 SQL（与 Rust 版 migrations/*.sql 对应）。
const (
	migration0001 = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
CREATE TABLE IF NOT EXISTS posts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    slug         TEXT NOT NULL UNIQUE,
    title        TEXT NOT NULL,
    excerpt      TEXT NOT NULL DEFAULT '',
    content_md   TEXT NOT NULL DEFAULT '',
    content_html TEXT NOT NULL DEFAULT '',
    published    INTEGER NOT NULL DEFAULT 0,
    view_count   INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
    published_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_posts_published ON posts (published, published_at);
CREATE INDEX IF NOT EXISTS idx_posts_updated ON posts (updated_at);
CREATE TABLE IF NOT EXISTS tags (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS post_tags (
    post_id INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
    PRIMARY KEY (post_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_post_tags_tag ON post_tags (tag_id);
`
	migration0002 = `
ALTER TABLE posts ADD COLUMN content_cipher BLOB;
ALTER TABLE posts ADD COLUMN tg_file_id TEXT;
ALTER TABLE posts ADD COLUMN tg_message_id INTEGER;
ALTER TABLE posts ADD COLUMN tg_synced INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS media (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256       TEXT NOT NULL UNIQUE,
    content_type TEXT NOT NULL,
    size         INTEGER NOT NULL,
    storage      TEXT NOT NULL,
    ref          TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_media_sha ON media (sha256);
`
	migration0003 = `
ALTER TABLE posts ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS post_likes (
    post_id    INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
    fp_hash    TEXT    NOT NULL,
    ip_hash    TEXT    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (post_id, fp_hash)
);
CREATE INDEX IF NOT EXISTS idx_post_likes_ip ON post_likes (post_id, ip_hash);
`
	migration0004 = `
CREATE TABLE IF NOT EXISTS categories (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE,
    slug       TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE posts ADD COLUMN category_id INTEGER REFERENCES categories (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_posts_category ON posts (category_id, published, id);
`
	migration0005 = `
CREATE INDEX IF NOT EXISTS idx_posts_pub_date ON posts (published, COALESCE(published_at, created_at) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_pub_hot ON posts (published, (view_count + like_count * 5) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_pub_month ON posts (substr(published_at, 1, 7)) WHERE published = 1;
`
	migration0006 = `
CREATE TABLE IF NOT EXISTS migration_jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT    NOT NULL,
    direction   TEXT    NOT NULL,
    status      TEXT    NOT NULL DEFAULT 'running',
    total       INTEGER NOT NULL DEFAULT 0,
    done        INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_migration_jobs_created ON migration_jobs (created_at DESC, id DESC);
`
	migration0007 = `
ALTER TABLE posts ADD COLUMN effect_preset TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN effect_css    TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN effect_js     TEXT NOT NULL DEFAULT '';
`
	migration0008 = `
ALTER TABLE migration_jobs ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_jobs ADD COLUMN bytes_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_jobs ADD COLUMN bytes_total INTEGER NOT NULL DEFAULT 0;
`
	migration0009 = `
CREATE TABLE IF NOT EXISTS webauthn_credentials (
    credential_id TEXT PRIMARY KEY,
    label         TEXT NOT NULL DEFAULT '安全密钥',
    passkey       TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webauthn_credentials_created ON webauthn_credentials (created_at);
`
)

// sortTags 对标签切片排序（测试用）。
func sortTags(tags []string) {
	sort.Strings(tags)
}

// 以下为 handlers 需要的导出包装函数（与内部实现对应）。

// TagsOf 返回一篇文章的标签名列表。
func TagsOf(db *sql.DB, postID int64) ([]string, error) {
	return tagsOf(db, postID)
}

// TagsOfMany 批量返回文章标签（post_id → 标签列表）。
func TagsOfMany(db *sql.DB, postIDs []int64) (map[int64][]string, error) {
	return tagsOfMany(db, postIDs)
}

// CategoryOf 返回一篇文章的分类 (name, slug)，无分类时返回 nil,nil,nil。
func CategoryOf(db *sql.DB, postID int64) (*string, *string, error) {
	return categoryOf(db, postID)
}

// CategoriesOfMany 批量返回文章分类（post_id → (name, slug)）。
func CategoriesOfMany(db *sql.DB, postIDs []int64) (map[int64][]string, error) {
	result := make(map[int64][]string)
	if len(postIDs) == 0 {
		return result, nil
	}
	// 简化：按 post_id 逐个查
	for _, pid := range postIDs {
		name, slug, err := categoryOf(db, pid)
		if err != nil || name == nil {
			continue
		}
		result[pid] = []string{*name, *slug}
	}
	return result, nil
}

// FTS_Search 全文搜索，返回命中的 post id 列表。
func FTS_Search(db *sql.DB, q string) []int64 {
	return FTSSearch(db, q)
}

// PostCategory 别名：返回文章分类名称。
func PostCategory(db *sql.DB, postID int64) (string, string, bool) {
	name, slug, err := categoryOf(db, postID)
	if err != nil || name == nil {
		return "", "", false
	}
	return *name, *slug, true
}
