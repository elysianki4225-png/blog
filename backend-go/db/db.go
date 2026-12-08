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
	ID            int64    `json:"id"`
	Slug          string   `json:"slug"`
	Title         string   `json:"title"`
	Excerpt       string   `json:"excerpt"`
	Published     bool     `json:"published"`
	ViewCount     int      `json:"view_count"`
	CreatedAt     string   `json:"created_at"`
	UpdatedAt     string   `json:"updated_at"`
	PublishedAt   string   `json:"published_at"`
	CategoryID    *int64   `json:"category_id,omitempty"`
	CategoryName  string   `json:"category_name,omitempty"`
	CategorySlug  string   `json:"category_slug,omitempty"`
	Tags          []string `json:"tags"`
	LikeCount     int      `json:"like_count"`
	TGFileID      string   `json:"tg_file_id,omitempty"`
	TGMessageID   int      `json:"tg_message_id,omitempty"`
	TGSynced      bool     `json:"tg_synced"`
	EffectPreset  string   `json:"effect_preset,omitempty"`
	EffectCSS     string   `json:"effect_css,omitempty"`
	EffectJS      string   `json:"effect_js,omitempty"`
	ContentCipher string   `json:"content_cipher,omitempty"` // 仅管理端 / 详情时返回
}

type Tag struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type Category struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Slug      string `json:"slug"`
	CreatedAt string `json:"created_at"`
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

	// 迁移清单（与 Rust backend/migrations/*.sql 一一对应）。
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

	// 幂等追踪：
	//   - _go_migrations：Go 版自己的记录表
	//   - _sqlx_migrations：Rust sqlx 的记录表（升级库已有 1..9 行 → 跳过，勿重跑 ALTER）
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS _go_migrations (
		name TEXT PRIMARY KEY,
		applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`); err != nil {
		return nil, fmt.Errorf("创建迁移记录表失败: %w", err)
	}

	for _, m := range migrations {
		applied, err := migrationApplied(db, m.name)
		if err != nil {
			return nil, fmt.Errorf("检查迁移 %s 状态失败: %w", m.name, err)
		}
		if applied {
			continue
		}
		// 单个迁移整体提交（部分失败不落半截 schema）
		tx, err := db.Begin()
		if err != nil {
			return nil, fmt.Errorf("迁移 %s 开启事务失败: %w", m.name, err)
		}
		if _, err := tx.Exec(m.sql); err != nil {
			tx.Rollback()
			// 兼容「schema 已就位但无记录」的库（早期无追踪版本跑过）：
			// duplicate column = 该 ALTER 的效果已存在 → 视为已应用。
			if isDuplicateColumnErr(err) {
				if _, rerr := db.Exec("INSERT OR IGNORE INTO _go_migrations (name) VALUES (?)", m.name); rerr != nil {
					return nil, fmt.Errorf("记录迁移 %s 失败: %w", m.name, rerr)
				}
				log.Printf("迁移 %s 已存在（记录并跳过）", m.name)
				continue
			}
			return nil, fmt.Errorf("迁移 %s 失败: %w", m.name, err)
		}
		if _, err := tx.Exec("INSERT INTO _go_migrations (name) VALUES (?)", m.name); err != nil {
			tx.Rollback()
			return nil, fmt.Errorf("记录迁移 %s 失败: %w", m.name, err)
		}
		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("迁移 %s 提交失败: %w", m.name, err)
		}
		log.Printf("迁移 %s 已应用", m.name)
	}

	return db, nil
}

// isDuplicateColumnErr 「duplicate column name」= 列已存在（迁移效果已达成）。
func isDuplicateColumnErr(err error) bool {
	return err != nil && strings.Contains(err.Error(), "duplicate column name")
}

// migrationApplied 是否已应用：查 _go_migrations（Go）或 _sqlx_migrations（Rust 升级库）。
// sqlx 的 version 是文件名前缀数字（0001_init.sql → 1）。
func migrationApplied(db *sql.DB, name string) (bool, error) {
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM _go_migrations WHERE name = ?", name).Scan(&n); err != nil {
		return false, err
	}
	if n > 0 {
		return true, nil
	}
	// 兼容 Rust sqlx 记录表（存在且含对应版本号）
	var exists int
	if err := db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations'").Scan(&exists); err != nil {
		return false, err
	}
	if exists == 0 {
		return false, nil
	}
	var version int64
	if _, err := fmt.Sscanf(name, "%d_", &version); err != nil {
		return false, nil
	}
	if err := db.QueryRow("SELECT COUNT(*) FROM _sqlx_migrations WHERE version = ?", version).Scan(&n); err != nil {
		return false, err
	}
	return n > 0, nil
}

// EnsureAdminPassword 首次启动时处理管理员密码（与 Rust db::ensure_admin_password 一致）：
//  1. RESET_ADMIN_PASSWORD → 强制重置（<8 报错）
//  2. 已有哈希 → 保持现状（升级老库补 passwordless=0）
//  3. ADMIN_PASSWORD（≥8）→ 首次写入
//  4. 全新安装 → admin_passwordless=1（前端引导二选一）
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
		// 升级而来的老库：补上 passwordless=0（明确不开放无密码）
		if v, _ := getMeta(db, "admin_passwordless"); v == nil {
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
		log.Println("管理员密码已从 ADMIN_PASSWORD 写入数据库（哈希存储）")
	} else {
		// 全新安装：保留「无密码首次进入」通道，由前端引导选择
		if v, _ := getMeta(db, "admin_passwordless"); v == nil {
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

// RebuildFTS 全量重建 FTS 索引（正文从密文解密后分词）。
func RebuildFTS(db *sql.DB, enabled bool, masterKey []byte) error {
	if !enabled {
		return nil
	}
	// FTS 不可用时静默跳过
	if _, err := db.Exec("DELETE FROM posts_fts"); err != nil {
		return nil
	}
	key := crypto.PostKey(masterKey)
	// 先读完所有行再写（MaxOpenConns=1：rows 未关闭时 Exec 会死锁）
	type ftsRow struct {
		id      int64
		title   string
		excerpt string
		cipher  []byte
	}
	rows, err := db.Query("SELECT id, title, excerpt, content_cipher FROM posts")
	if err != nil {
		return err
	}
	var all []ftsRow
	for rows.Next() {
		var r ftsRow
		if err := rows.Scan(&r.id, &r.title, &r.excerpt, &r.cipher); err != nil {
			rows.Close()
			return err
		}
		all = append(all, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range all {
		body := ""
		if len(r.cipher) > 0 {
			if dec, err := crypto.DecryptStr(key, r.cipher); err == nil {
				body = dec
			}
		}
		db.Exec("DELETE FROM posts_fts WHERE post_id = ?", r.id)
		db.Exec("INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)", r.id, r.title, r.excerpt, body)
	}
	return nil
}

// MigrateLegacyPlaintext 老库迁移：明文正文 → 密文 BLOB，然后清空并删除明文列。
// 幂等：列已不存在时直接返回（与 Rust db::migrate_legacy_plaintext 一致）。
func MigrateLegacyPlaintext(db *sql.DB, masterKey []byte) error {
	// 明文列还在吗？
	if err := db.QueryRow("SELECT content_md, content_html FROM posts LIMIT 1").Scan(new(string), new(string)); err != nil {
		// 列不存在（已迁移）→ 跳过；其它错误也跳过（与 fetch_optional err 分支一致）
		if strings.Contains(err.Error(), "no such column") {
			return nil
		}
		// probe 有行时 Scan 成功；无行时 ErrNoRows —— 列存在，继续
		if err != sql.ErrNoRows {
			return nil
		}
	}
	key := crypto.PostKey(masterKey)
	rows, err := db.Query("SELECT id, content_md, content_html FROM posts WHERE content_cipher IS NULL")
	if err != nil {
		return err
	}
	migrated := 0
	type pending struct {
		id       int64
		md, html string
	}
	var todo []pending
	for rows.Next() {
		var p pending
		if err := rows.Scan(&p.id, &p.md, &p.html); err != nil {
			rows.Close()
			return err
		}
		todo = append(todo, p)
	}
	rows.Close()
	for _, p := range todo {
		body := p.html
		if strings.TrimSpace(p.md) != "" {
			body = p.md
		}
		cipher, err := crypto.EncryptStr(key, body)
		if err != nil {
			return err
		}
		if _, err := db.Exec("UPDATE posts SET content_cipher = ? WHERE id = ?", cipher, p.id); err != nil {
			return err
		}
		migrated++
	}
	if migrated > 0 {
		log.Printf("已加密迁移 %d 篇旧文章的正文", migrated)
	}
	db.Exec("UPDATE posts SET content_md = '', content_html = ''")
	// 删除列（best-effort：SQLite < 3.35 保留空列也无害）
	for _, col := range []string{"content_md", "content_html"} {
		if _, err := db.Exec(fmt.Sprintf("ALTER TABLE posts DROP COLUMN %s", col)); err != nil {
			log.Printf("删除列 %s 失败（SQLite 版本过旧？）: %v", col, err)
		}
	}
	return nil
}

// SeedDemoContent 首次启动且没有任何文章时，写入两篇示例文章（Published）。
func SeedDemoContent(db *sql.DB, masterKey []byte) error {
	var count int64
	if err := db.QueryRow("SELECT COUNT(*) FROM posts").Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}

	welcome := `
# 欢迎

这是你的第一篇文章，写于博客首次启动时。它演示了 Markdown 的常用语法：

## Markdown 速览

- **加粗**、*斜体*、~~删除线~~、` + "`行内代码`" + `
- [链接](https://example.com)
- 表格、任务列表、脚注、代码块

| 特性 | 状态 |
| --- | --- |
| Markdown 渲染 | 支持 |
| 标签 | 支持 |
| RSS 订阅 | 支持 |

` + "```bash" + `
ps -o rss= -p $(pgrep blog-backend)
` + "```" + `

> 到 ` + "`/admin`" + ` 登录管理员面板，就可以删除这篇文章并开始写作了。
`

	guide := `
# 使用指南

## 部署

部署脚本会完成：系统依赖安装 → 源码拉取 → Rust 后端编译 → systemd 守护 → Nginx 反代 → HTTPS（可选）。

## 管理后台

- 地址：` + "`https://你的域名/admin`" + `
- 文章管理（草稿/发布）、Markdown 实时预览、标签、浏览量统计、修改密码

## HTTPS

1. **普通域名**：脚本调用 certbot 签发 Let's Encrypt 证书（需要域名解析到本机且 80 端口可达）。
2. **Cloudflare 橙色云**：源站使用自签名证书 + 443，请把 Cloudflare SSL/TLS 模式设置为 **Full**。
3. **没有域名**：脚本可以生成 ` + "`随机前缀.<你的IP>.nip.io`" + ` 的免费域名，同样可以签发证书。
`

	if err := insertSeedPost(db, masterKey, "welcome", "欢迎", "首次启动时自动写入的示例文章。", welcome, []string{"入门", "公告"}); err != nil {
		return err
	}
	if err := insertSeedPost(db, masterKey, "get-started", "使用指南", "部署、HTTPS、管理员面板说明。", guide, []string{"部署", "指南"}); err != nil {
		return err
	}
	log.Println("已写入 2 篇示例文章")
	return nil
}

func insertSeedPost(db *sql.DB, masterKey []byte, slug, title, excerpt, contentMD string, tags []string) error {
	key := crypto.PostKey(masterKey)
	cipher, err := crypto.EncryptStr(key, contentMD)
	if err != nil {
		return fmt.Errorf("加密种子文章 %s: %w", slug, err)
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at) VALUES (?, ?, ?, ?, 1, datetime('now'))",
		slug, title, excerpt, cipher); err != nil {
		tx.Rollback()
		return err
	}
	var postID int64
	if err := tx.QueryRow("SELECT id FROM posts WHERE slug = ?", slug).Scan(&postID); err != nil {
		tx.Rollback()
		return err
	}
	for _, tag := range tags {
		if _, err := tx.Exec("INSERT OR IGNORE INTO tags (name) VALUES (?)", tag); err != nil {
			tx.Rollback()
			return err
		}
		var tagID int64
		if err := tx.QueryRow("SELECT id FROM tags WHERE name = ?", tag).Scan(&tagID); err != nil {
			tx.Rollback()
			return err
		}
		if _, err := tx.Exec("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)", postID, tagID); err != nil {
			tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

// PurgeOldIPHashes 点赞 IP 哈希保留期：30 天后清空（计数与 fp 幂等不受影响）。
func PurgeOldIPHashes(db *sql.DB) {
	db.Exec("UPDATE post_likes SET ip_hash = '' WHERE ip_hash != '' AND created_at < datetime('now', '-30 days')")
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
	ID         int64  `json:"id"`
	Kind       string `json:"kind"`
	Direction  string `json:"direction"`
	Status     string `json:"status"`
	Total      int    `json:"total"`
	Done       int    `json:"done"`
	Failed     int    `json:"failed"`
	Skipped    int    `json:"skipped"`
	LastError  string `json:"last_error,omitempty"`
	BytesDone  int64  `json:"bytes_done"`
	BytesTotal int64  `json:"bytes_total"`
	CreatedAt  string `json:"created_at"`
	UpdatedAt  string `json:"updated_at"`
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
