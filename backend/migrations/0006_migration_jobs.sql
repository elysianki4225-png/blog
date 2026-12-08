-- v0.3 Phase 5：磁盘 ↔ Telegram 迁移任务记录（admin 面板发起，可查询进度）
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
