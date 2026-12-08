//! 博客后端 Go 版本入口：配置 → 数据库迁移 → 路由 → 静态托管。
//! 与 Rust 版本保持完全一致的 HTTP API 契约，供前端 docs/ 直接调用。

package main

import (
	"log"
	"net/http"

	"blog-backend-go/config"
	"blog-backend-go/db"
	"blog-backend-go/handlers"
	"blog-backend-go/settings"
)

func main() {
	cfg := config.FromEnv()

	pool, err := db.ConnectAndMigrate(cfg)
	if err != nil {
		log.Fatalf("数据库初始化失败: %v", err)
	}
	defer pool.Close()

	// 管理员密码初始化（首次启动）
	if err := db.EnsureAdminPassword(pool, cfg); err != nil {
		log.Fatalf("管理员密码初始化失败: %v", err)
	}

	// 站点缺省设置 + FTS 虚表
	if err := settings.EnsureSiteDefaults(pool, cfg); err != nil {
		log.Fatalf("站点默认设置初始化失败: %v", err)
	}
	ftsOk := db.EnsureFTS(pool) && cfg.FTSEnabled

	// 老库迁移：明文正文 → 密文 BLOB（幂等）
	if err := db.MigrateLegacyPlaintext(pool, cfg); err != nil {
		log.Fatalf("老库迁移失败: %v", err)
	}

	// FTS 与正文不一致时自愈
	ftsCount, _ := db.FTSCount(pool)
	postCount, _ := db.PostCount(pool)
	if ftsOk && ftsCount != postCount {
		if err := db.RebuildFTS(pool, true); err != nil {
			log.Printf("FTS 重建失败: %v", err)
		}
	}

	// 种子示例内容
	if err := db.SeedDemoContent(pool, cfg); err != nil {
		log.Fatalf("种子内容写入失败: %v", err)
	}

	// 进程重启：残留的迁移任务标记为中断
	db.RecoverInterruptedJobs(pool)

	// WebAuthn（由 PUBLIC_BASE_URL 的域名构造；不可用时优雅降级）
	webauthn := handlers.BuildWebAuthn(cfg.PublicBaseURL)
	if webauthn == nil {
		log.Printf("安全密钥未启用：PUBLIC_BASE_URL 不包含可用于 WebAuthn 的域名（当前为 %s）", cfg.PublicBaseURL)
	}

	// 构建 handler 集合
	h := handlers.New(pool, cfg, webauthn)

	// 路由
	mux := http.NewServeMux()

	// 公开 API
	mux.HandleFunc("GET /api/health", h.Health)
	mux.HandleFunc("GET /api/posts", h.ListPosts)
	mux.HandleFunc("GET /api/posts/{slug}", h.GetPost)
	mux.HandleFunc("POST /api/posts/{slug}/view", h.ViewPost)
	mux.HandleFunc("GET /api/tags", h.ListTags)
	mux.HandleFunc("GET /api/stats", h.PublicStats)
	mux.HandleFunc("GET /api/posts/{slug}/like", h.GetLike)
	mux.HandleFunc("POST /api/posts/{slug}/like", h.ToggleLike)
	mux.HandleFunc("GET /api/categories", h.ListCategories)
	mux.HandleFunc("GET /api/archive", h.Archive)
	mux.HandleFunc("GET /rss.xml", h.RSS)

	// 管理端会话
	mux.HandleFunc("POST /api/admin/login", h.AdminLogin)
	mux.HandleFunc("POST /api/admin/logout", h.AdminLogout)
	mux.HandleFunc("GET /api/admin/me", h.AdminMe)
	mux.HandleFunc("GET /api/admin/first-run", h.AdminFirstRun)
	mux.HandleFunc("POST /api/admin/setup-first", h.AdminSetupFirst)

	// 安全密钥（WebAuthn）
	mux.HandleFunc("GET /api/admin/passkeys", h.PasskeyList)
	mux.HandleFunc("POST /api/admin/passkeys/register/start", h.PasskeyRegisterStart)
	mux.HandleFunc("POST /api/admin/passkeys/register/finish", h.PasskeyRegisterFinish)
	mux.HandleFunc("POST /api/admin/passkeys/login/start", h.PasskeyLoginStart)
	mux.HandleFunc("POST /api/admin/passkeys/login/finish", h.PasskeyLoginFinish)
	mux.HandleFunc("DELETE /api/admin/passkeys/{credential_id}", h.PasskeyDelete)

	// 管理端文章
	mux.HandleFunc("GET /api/admin/posts", h.AdminListPosts)
	mux.HandleFunc("POST /api/admin/posts", h.AdminCreatePost)
	mux.HandleFunc("GET /api/admin/posts/{id}", h.AdminGetPost)
	mux.HandleFunc("PUT /api/admin/posts/{id}", h.AdminUpdatePost)
	mux.HandleFunc("DELETE /api/admin/posts/{id}", h.AdminDeletePost)
	mux.HandleFunc("POST /api/admin/posts/{id}/toggle-publish", h.AdminTogglePublish)
	mux.HandleFunc("POST /api/admin/preview", h.AdminPreview)

	// 设置/存储/域名
	mux.HandleFunc("GET /api/admin/settings", h.AdminSettingsGet)
	mux.HandleFunc("PUT /api/admin/settings", h.AdminSettingsPut)
	mux.HandleFunc("POST /api/admin/settings/test-telegram", h.AdminTestTelegram)
	mux.HandleFunc("GET /api/admin/tg-proxy", h.TGProxyGet)
	mux.HandleFunc("PUT /api/admin/tg-proxy", h.TGProxyPut)
	mux.HandleFunc("DELETE /api/admin/tg-proxy", h.TGProxyDelete)
	mux.HandleFunc("POST /api/admin/tg-proxy/probe", h.TGProxyProbe)
	mux.HandleFunc("POST /api/admin/xray/install", h.XrayInstall)
	mux.HandleFunc("POST /api/admin/xray/uninstall", h.XrayUninstall)
	mux.HandleFunc("GET /api/admin/storage/stats", h.StorageStats)
	mux.HandleFunc("GET /api/admin/storage/jobs", h.StorageJobs)
	mux.HandleFunc("POST /api/admin/storage/preflight", h.StoragePreflight)
	mux.HandleFunc("POST /api/admin/storage/migrate", h.StorageMigrate)
	mux.HandleFunc("POST /api/admin/storage/jobs/{id}/cancel", h.StorageCancelJob)
	mux.HandleFunc("POST /api/admin/uploads", h.AdminUpload)
	mux.HandleFunc("GET /api/admin/domain", h.DomainGet)
	mux.HandleFunc("PUT /api/admin/domain", h.DomainPut)
	mux.HandleFunc("POST /api/admin/domain/preview", h.DomainPreview)
	mux.HandleFunc("POST /api/admin/domain/apply", h.DomainApply)

	// 公共媒体（解密流式返回）
	mux.HandleFunc("GET /api/media/{name}", h.MediaGet)

	// /admin → 管理员面板（目录里自带 index.html，自动 301 到 /admin/）
	staticDir := cfg.StaticDir
	adminDir := staticDir + "/admin"
	sharedDir := staticDir + "/shared"
	blogDir := staticDir + "/blog"

	mux.Handle("/admin/", http.StripPrefix("/admin", http.FileServer(http.Dir(adminDir))))
	mux.Handle("/shared/", http.StripPrefix("/shared", http.FileServer(http.Dir(sharedDir))))
	mux.Handle("/", http.FileServer(http.Dir(blogDir)))

	bind := cfg.Bind
	log.Printf("博客后端启动，监听 http://%s", bind)
	if err := http.ListenAndServe(bind.String(), mux); err != nil {
		log.Fatalf("服务器启动失败: %v", err)
	}
}
