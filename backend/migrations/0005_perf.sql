-- v0.3 — 性能：keyset 游标分页 + 归档/热门排序的覆盖/表达式索引

-- 按发布时间排序（最新/最早）
CREATE INDEX IF NOT EXISTS idx_posts_pub_date ON posts (published, COALESCE(published_at, created_at) DESC, id DESC);
-- 热门排序
CREATE INDEX IF NOT EXISTS idx_posts_pub_hot ON posts (published, (view_count + like_count * 5) DESC, id DESC);
-- 归档：按月聚合（partial expression index）
CREATE INDEX IF NOT EXISTS idx_posts_pub_month ON posts (substr(published_at, 1, 7)) WHERE published = 1;
