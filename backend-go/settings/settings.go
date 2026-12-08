package settings

import (
	"database/sql"
	"blog-backend-go/config"
)

const DEFAULT_ACCENT = "#3b82f6"

// EnsureSiteDefaults 写入缺省站点设置（meta 表）。
func EnsureSiteDefaults(db *sql.DB, cfg *config.Config) error {
	upsertMeta(db, "site_name", cfg.SiteName)
	upsertMeta(db, "site_accent", cfg.SiteAccent)
	return nil
}

func upsertMeta(db *sql.DB, key, value string) {
	db.Exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
}
