-- v0.2 — 内容保险箱：正文密文存储 + 媒体索引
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
