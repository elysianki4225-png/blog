-- v0.3.1 — 迁移任务：预检与进度细化
-- skipped: 因超出 TG Bot API 上限等原因被跳过（不计入 failed）
-- bytes_done / bytes_total: 字节级进度（按媒体原始大小累计）
-- 老任务行保持默认值，向后兼容。
ALTER TABLE migration_jobs ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_jobs ADD COLUMN bytes_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_jobs ADD COLUMN bytes_total INTEGER NOT NULL DEFAULT 0;
