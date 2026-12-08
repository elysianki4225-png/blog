// SQLite 连接、迁移、元数据、FTS、种子内容（与 Go db/db.go 对应）。
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './crypto.js';

// 迁移清单（从 backend/migrations/*.sql 生成，与 Go db.go 内嵌一致）。
export const MIGRATIONS = [
	{ name: "0001_init", sql: `-- v0.1 — 初始 schema
-- 设计原则：单文件 SQLite、零外部依赖、外键级联保证一致性。

PRAGMA foreign_keys = ON;

-- 键值配置表（存放 admin 密码哈希等内部设置）
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- 管理员会话（不透明随机 token，可吊销）
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

-- 文章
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

-- 标签（多对多）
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
` },
	{ name: "0002_secure", sql: `-- v0.2 — 内容保险箱：正文密文存储 + 媒体索引
-- 正文以 AES-256-GCM 密文存入 posts.content_cipher（nonce || ciphertext），
-- 标题/摘要/标签保持明文（列表与排序需要），全文搜索见 posts_fts（由代码维护，plain 分词）。

ALTER TABLE posts ADD COLUMN content_cipher BLOB;
ALTER TABLE posts ADD COLUMN tg_file_id TEXT;
ALTER TABLE posts ADD COLUMN tg_message_id INTEGER;
ALTER TABLE posts ADD COLUMN tg_synced INTEGER NOT NULL DEFAULT 0;

-- 媒体（图片）：密文落盘或进 TG；明文永不落盘
CREATE TABLE IF NOT EXISTS media (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256       TEXT NOT NULL UNIQUE,      -- 明文图片的 SHA-256（内容寻址 + 幂等）
    content_type TEXT NOT NULL,
    size         INTEGER NOT NULL,
    storage      TEXT NOT NULL,             -- disk | telegram
    ref          TEXT NOT NULL,             -- disk: <sha256>.bin；telegram: <file_id>:<message_id>
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_media_sha ON media (sha256);
` },
	{ name: "0003_likes", sql: `-- v0.3 — 爱心（点赞）：匿名可点，防滥用靠「指纹哈希唯一 + IP 哈希计数」
-- - 明文不落库：fp_hash = sha256(fp + ':' + like_salt)，ip_hash 同理（salt 只存服务端 meta）
-- - like_count 冗余计数避免 COUNT（热门排序直接利用索引）

ALTER TABLE posts ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS post_likes (
    post_id    INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
    fp_hash    TEXT    NOT NULL,
    ip_hash    TEXT    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (post_id, fp_hash)
);
CREATE INDEX IF NOT EXISTS idx_post_likes_ip ON post_likes (post_id, ip_hash);
` },
	{ name: "0004_categories", sql: `-- v0.3 — 分类（单分类：一篇文章最多一个）；标签仍为多对多
-- 删除分类不删文章（置空 category_id）

CREATE TABLE IF NOT EXISTS categories (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE,
    slug       TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE posts ADD COLUMN category_id INTEGER REFERENCES categories (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_posts_category ON posts (category_id, published, id);
` },
	{ name: "0005_perf", sql: `-- v0.3 — 性能：keyset 游标分页 + 归档/热门排序的覆盖/表达式索引

-- 按发布时间排序（最新/最早）
CREATE INDEX IF NOT EXISTS idx_posts_pub_date ON posts (published, COALESCE(published_at, created_at) DESC, id DESC);
-- 热门排序
CREATE INDEX IF NOT EXISTS idx_posts_pub_hot ON posts (published, (view_count + like_count * 5) DESC, id DESC);
-- 归档：按月聚合（partial expression index）
CREATE INDEX IF NOT EXISTS idx_posts_pub_month ON posts (substr(published_at, 1, 7)) WHERE published = 1;
` },
	{ name: "0006_migration_jobs", sql: `-- v0.3 Phase 5：磁盘 ↔ Telegram 迁移任务记录（admin 面板发起，可查询进度）
CREATE TABLE IF NOT EXISTS migration_jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT    NOT NULL,                -- media_to_tg | media_to_disk | posts_mirror
    direction   TEXT    NOT NULL,                -- 'to_telegram' | 'to_disk'（展示用）
    status      TEXT    NOT NULL DEFAULT 'running', -- running | done | failed
    total       INTEGER NOT NULL DEFAULT 0,
    done        INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_migration_jobs_created ON migration_jobs (created_at DESC, id DESC);
` },
	{ name: "0007_effects", sql: `-- v0.3 Phase 6：文章特效（预设 / 自定义 CSS（服务端已加 .post-scope 前缀）/ 自定义 JS（iframe 沙箱执行））
ALTER TABLE posts ADD COLUMN effect_preset TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN effect_css    TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN effect_js     TEXT NOT NULL DEFAULT '';
` },
	{ name: "0008_migration_jobs_preflight", sql: `-- v0.3.1 — 迁移任务：预检与进度细化
-- skipped: 因超出 TG Bot API 上限等原因被跳过（不计入 failed）
-- bytes_done / bytes_total: 字节级进度（按媒体原始大小累计）
-- 老任务行保持默认值，向后兼容。
ALTER TABLE migration_jobs ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_jobs ADD COLUMN bytes_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_jobs ADD COLUMN bytes_total INTEGER NOT NULL DEFAULT 0;
` },
	{ name: "0009_webauthn", sql: `-- v0.4 — 通行密钥 / 安全密钥（WebAuthn / FIDO2）
-- 管理员可以在「设置 → 安全密钥」里注册自己的手机 / 电脑 / 硬件密钥（如 YubiKey），
-- 之后在登录页用「安全密钥登录」直接进入后台（公钥认证，替代密码）。
-- 仅保存公钥等验证所需的数据（认证器私钥永远不出设备）。
CREATE TABLE IF NOT EXISTS webauthn_credentials (
    credential_id TEXT PRIMARY KEY,             -- base64url 的 credential id（原始字节）
    label         TEXT NOT NULL DEFAULT '安全密钥',
    passkey       TEXT NOT NULL,                -- Passkey 的 JSON 序列化（公钥 + 计数器等）
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webauthn_credentials_created ON webauthn_credentials (created_at);
` },
];

let db = null;

// connectAndMigrate 打开数据库、设置 WAL/外键、执行迁移（幂等）。
export function connectAndMigrate(file) {
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');

  // 幂等追踪：_go_migrations（Go/Node 共用名）+ 兼容 Rust sqlx 记录表。
  db.exec(`CREATE TABLE IF NOT EXISTS _go_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  for (const m of MIGRATIONS) {
    if (migrationApplied(m.name)) continue;
    try {
      db.exec('BEGIN');
      db.exec(m.sql);
      db.prepare('INSERT INTO _go_migrations (name) VALUES (?)').run(m.name);
      db.exec('COMMIT');
      console.log(`迁移 ${m.name} 已应用`);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* noop */ }
      const msg = String(err && err.message || err);
      if (msg.includes('duplicate column name')) {
        // schema 已就位但无记录 → 视为已应用
        db.prepare('INSERT OR IGNORE INTO _go_migrations (name) VALUES (?)').run(m.name);
        console.log(`迁移 ${m.name} 已存在（记录并跳过）`);
        continue;
      }
      throw new Error(`迁移 ${m.name} 失败: ${msg}`);
    }
  }
  return db;
}

function migrationApplied(name) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM _go_migrations WHERE name = ?').get(name);
  if (row && row.n > 0) return true;
  const t = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations'`).get();
  if (!t || t.n === 0) return false;
  const m = /^(\d+)_/.exec(name);
  if (!m) return false;
  const v = db.prepare('SELECT COUNT(*) AS n FROM _sqlx_migrations WHERE version = ?').get(Number(m[1]));
  return !!(v && v.n > 0);
}

export function getDb() {
  if (!db) throw new Error('数据库未初始化');
  return db;
}

// ---------- 元数据 ----------

export function upsertMeta(key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export function getMeta(key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setMeta(key, value) {
  upsertMeta(key, value);
}

// ---------- 启动初始化 ----------

// ensureAdminPassword 首次启动处理管理员密码（与 Go 一致）。
export async function ensureAdminPassword(cfg) {
  if (cfg.resetAdminPassword !== '') {
    if (cfg.resetAdminPassword.length < 8) throw new Error('RESET_ADMIN_PASSWORD 至少需要 8 个字符');
    upsertMeta('admin_password_hash', await hashPassword(cfg.resetAdminPassword));
    upsertMeta('admin_passwordless', '0');
    console.log('管理员密码已按 RESET_ADMIN_PASSWORD 重置');
    return;
  }
  const existing = getMeta('admin_password_hash');
  if (existing !== null) {
    // 升级老库：补 passwordless=0
    if (getMeta('admin_passwordless') === null) upsertMeta('admin_passwordless', '0');
    return;
  }
  if (cfg.adminPassword !== '' && cfg.adminPassword.length >= 8) {
    upsertMeta('admin_password_hash', await hashPassword(cfg.adminPassword));
    upsertMeta('admin_passwordless', '0');
    console.log('管理员密码已从 ADMIN_PASSWORD 写入数据库（哈希存储）');
  } else {
    if (getMeta('admin_passwordless') === null) upsertMeta('admin_passwordless', '1');
    console.log('未设置管理员密码：/admin 首次进入将可选「无密码直接进入」或「自动生成密码」');
  }
}

// adminPasswordlessOpen 无密码通道是否开启（仅当没有密码哈希时）。
export function adminPasswordlessOpen() {
  if (getMeta('admin_passwordless') !== '1') return false;
  return getMeta('admin_password_hash') === null;
}

export function postCount() {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM posts').get().n);
}

export function ftsCount() {
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM posts_fts').get().n);
  } catch {
    return -1;
  }
}

export function ensureFTS() {
  try {
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(post_id UNINDEXED, title, excerpt, body)');
    return true;
  } catch {
    return false;
  }
}

// rebuildFTS 全量重建 FTS（正文从密文解密）。
export function rebuildFTS(masterKey, decryptStrFn) {
  ensureFTS();
  try { db.exec('DELETE FROM posts_fts'); } catch { return; }
  const key = derivePostKey(masterKey);
  const rows = db.prepare('SELECT id, title, excerpt, content_cipher FROM posts').all();
  for (const r of rows) {
    let body = '';
    if (r.content_cipher && r.content_cipher.length > 0) {
      try { body = decryptStrFn(key, r.content_cipher); } catch { body = ''; }
    }
    db.prepare('DELETE FROM posts_fts WHERE post_id = ?').run(r.id);
    db.prepare('INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)').run(r.id, r.title, r.excerpt, body);
  }
}

// migrateLegacyPlaintext 明文正文 → 密文 BLOB（幂等）。
export function migrateLegacyPlaintext(masterKey, encryptStrFn, decryptStrFn) {
  let hasPlain = false;
  try {
    db.prepare('SELECT content_md, content_html FROM posts LIMIT 1').get();
    hasPlain = true;
  } catch (err) {
    if (String(err.message).includes('no such column')) hasPlain = false;
    // 无行但列存在 → get 返回 undefined 不抛错；列存在时继续
    else hasPlain = true;
  }
  if (!hasPlain) return;
  const key = derivePostKey(masterKey);
  const rows = db.prepare("SELECT id, content_md, content_html FROM posts WHERE content_cipher IS NULL").all();
  let migrated = 0;
  for (const p of rows) {
    let body = p.content_html || '';
    if (String(p.content_md || '').trim() !== '') body = p.content_md;
    db.prepare('UPDATE posts SET content_cipher = ? WHERE id = ?').run(encryptStrFn(key, body), p.id);
    migrated++;
  }
  if (migrated > 0) console.log(`已加密迁移 ${migrated} 篇旧文章的正文`);
  try {
    db.exec("UPDATE posts SET content_md = '', content_html = ''");
    db.exec('ALTER TABLE posts DROP COLUMN content_md');
    db.exec('ALTER TABLE posts DROP COLUMN content_html');
  } catch {
    // SQLite 版本过旧时保留空列也无害
  }
}

import { postKey as derivePostKey } from './crypto.js';

// seedDemoContent 首启无文章时写入两篇示例。
export function seedDemoContent(masterKey, encryptStrFn) {
  if (postCount() > 0) return;
  const welcome = [
    '',
    '# 欢迎',
    '',
    '这是你的第一篇文章，写于博客首次启动时。它演示了 Markdown 的常用语法：',
    '',
    '## Markdown 速览',
    '',
    '- **加粗**、*斜体*、~~删除线~~、`行内代码`',
    '- [链接](https://example.com)',
    '- 表格、任务列表、脚注、代码块',
    '',
    '| 特性 | 状态 |',
    '| --- | --- |',
    '| Markdown 渲染 | 支持 |',
    '| 标签 | 支持 |',
    '| RSS 订阅 | 支持 |',
    '',
    '```bash',
    'ps -o rss= -p $(pgrep blog-backend)',
    '```',
    '',
    '> 到 `/admin` 登录管理员面板，就可以删除这篇文章并开始写作了。',
    '',
  ].join('\n');
  const guide = [
    '',
    '# 使用指南',
    '',
    '## 部署',
    '',
    '部署脚本会完成：系统依赖安装 → 源码拉取 → 后端编译 → systemd 守护 → Nginx 反代 → HTTPS（可选）。',
    '',
    '## 管理后台',
    '',
    '- 地址：`https://你的域名/admin`',
    '- 文章管理（草稿/发布）、Markdown 实时预览、标签、浏览量统计、修改密码',
    '',
    '## HTTPS',
    '',
    '1. **普通域名**：脚本调用 certbot 签发 Let\'s Encrypt 证书（需要域名解析到本机且 80 端口可达）。',
    '2. **Cloudflare 橙色云**：源站使用自签名证书 + 443，请把 Cloudflare SSL/TLS 模式设置为 **Full**。',
    '3. **没有域名**：脚本可以生成 `随机前缀.<你的IP>.nip.io` 的免费域名，同样可以签发证书。',
    '',
  ].join('\n');
  insertSeedPost('welcome', '欢迎', '首次启动时自动写入的示例文章。', welcome, ['入门', '公告'], masterKey, encryptStrFn);
  insertSeedPost('get-started', '使用指南', '部署、HTTPS、管理员面板说明。', guide, ['部署', '指南'], masterKey, encryptStrFn);
  console.log('已写入 2 篇示例文章');
}

function insertSeedPost(slug, title, excerpt, contentMD, tags, masterKey, encryptStrFn) {
  const key = derivePostKey(masterKey);
  const cipher = encryptStrFn(key, contentMD);
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at) VALUES (?, ?, ?, ?, 1, datetime(\'now\'))')
      .run(slug, title, excerpt, cipher);
    const postID = db.prepare('SELECT id FROM posts WHERE slug = ?').get(slug).id;
    for (const tag of tags) {
      db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(tag);
      const tagID = db.prepare('SELECT id FROM tags WHERE name = ?').get(tag).id;
      db.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)').run(postID, tagID);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// purgeOldIPHashes 点赞 IP 哈希 30 天清理。
export function purgeOldIPHashes() {
  db.exec("UPDATE post_likes SET ip_hash = '' WHERE ip_hash != '' AND created_at < datetime('now', '-30 days')");
}

// recoverInterruptedJobs 残留 running 任务标记失败。
export function recoverInterruptedJobs() {
  db.exec("UPDATE migration_jobs SET status = 'failed', last_error = '进程重启，任务中断', updated_at = datetime('now') WHERE status = 'running'");
}

// ---------- 标签 / 分类 ----------

export function tagsOf(postID) {
  return db.prepare(`SELECT t.name FROM tags t JOIN post_tags pt ON pt.tag_id = t.id WHERE pt.post_id = ? ORDER BY t.name`).all(postID).map(r => r.name);
}

export function tagsOfMany(postIDs) {
  const out = new Map();
  if (postIDs.length === 0) return out;
  const ph = postIDs.map(() => '?').join(',');
  const rows = db.prepare(`SELECT pt.post_id, t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id IN (${ph}) ORDER BY t.name`).all(...postIDs);
  for (const r of rows) {
    if (!out.has(r.post_id)) out.set(r.post_id, []);
    out.get(r.post_id).push(r.name);
  }
  return out;
}

export function categoryOf(postID) {
  const row = db.prepare(`SELECT c.name, c.slug FROM posts p JOIN categories c ON c.id = p.category_id WHERE p.id = ?`).get(postID);
  return row ? { name: row.name, slug: row.slug } : null;
}

export function categoriesOfMany(postIDs) {
  const out = new Map();
  for (const pid of postIDs) {
    const c = categoryOf(pid);
    if (c) out.set(pid, c);
  }
  return out;
}

export function categoryIDByName(name) {
  name = name.trim();
  const exist = db.prepare('SELECT id FROM categories WHERE name = ?').get(name);
  if (exist) return exist.id;
  let slug = slugifyCategory(name);
  let finalSlug = slug;
  for (let i = 2; ; i++) {
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM categories WHERE slug = ?').get(finalSlug);
    if (!cnt || cnt.n === 0) break;
    finalSlug = `${slug}-${i}`;
  }
  const res = db.prepare('INSERT INTO categories (name, slug) VALUES (?, ?)').run(name, finalSlug);
  return Number(res.lastInsertRowid);
}

function slugifyCategory(name) {
  let slug = '';
  let lastDash = false;
  for (const ch of name.toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) {
      slug += ch;
      lastDash = false;
    } else if (!lastDash && slug.length > 0) {
      slug += '-';
      lastDash = true;
    }
  }
  slug = slug.replace(/-+$/, '');
  if (slug === '') {
    // FNV-1a 32 位（与 Go 一致）→ cat-<hex8>
    let h = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffn;
    for (const b of Buffer.from(name, 'utf8')) {
      h ^= BigInt(b);
      h = (h * prime) & 0x1ffffffffffffffffn;
    }
    return `cat-${(h & mask).toString(16).padStart(8, '0')}`;
  }
  return slug;
}

// ---------- FTS ----------

export function ftsInsertRow(postID, title, excerpt, body) {
  try {
    db.prepare('DELETE FROM posts_fts WHERE post_id = ?').run(postID);
    db.prepare('INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)').run(postID, title, excerpt, body);
  } catch {
    // FTS 不可用时静默
  }
}

function ftsMatchQuery(q) {
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}

export function ftsSearch(q) {
  const matchQ = ftsMatchQuery(q);
  if (matchQ === '') return [];
  try {
    return db.prepare('SELECT post_id FROM posts_fts WHERE posts_fts MATCH ? LIMIT 5001').all(matchQ).map(r => Number(r.post_id));
  } catch {
    return [];
  }
}

export function ftsEnabledExists() {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='posts_fts'`).get();
    return !!(row && row.n > 0);
  } catch {
    return false;
  }
}
