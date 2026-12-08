-- v0.3 — 分类（单分类：一篇文章最多一个）；标签仍为多对多
-- 删除分类不删文章（置空 category_id）

CREATE TABLE IF NOT EXISTS categories (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE,
    slug       TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE posts ADD COLUMN category_id INTEGER REFERENCES categories (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_posts_category ON posts (category_id, published, id);
