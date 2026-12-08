-- v0.3 — 爱心（点赞）：匿名可点，防滥用靠「指纹哈希唯一 + IP 哈希计数」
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
