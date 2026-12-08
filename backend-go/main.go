//! 博客后端 Go 版本入口：配置 → 数据库迁移 → 主密钥 → 路由 → 静态托管。
//! 与 Rust 版本保持一致的 HTTP API 契约，供前端 docs/ 直接调用。

package main

import (
	"log"
	"net/http"
	"os"

	"blog-backend-go/config"
	"blog-backend-go/crypto"
	"blog-backend-go/db"
	"blog-backend-go/handlers"
	"blog-backend-go/settings"
)

func main() {
	cfg := config.FromEnv()

	// 1. 数据库连接 + 迁移
	pool, err := db.ConnectAndMigrate(cfg)
	if err != nil {
		log.Fatalf("数据库初始化失败: %v", err)
	}
	defer pool.Close()

	// 2. 管理员密码初始化（首次启动）
	if err := db.EnsureAdminPassword(pool, cfg); err != nil {
		log.Fatalf("管理员密码初始化失败: %v", err)
	}

	// 3. 内容加密主密钥（固定、服务器驻留，0600）
	secretPath := crypto.DefaultSecretPath(cfg.UploadDir)
	masterKey, err := crypto.LoadOrCreateKey(secretPath)
	if err != nil {
		log.Fatalf("主密钥初始化失败: %v", err)
	}

	// 4. 站点缺省设置（meta）与 FTS5 虚表
	fb := settings.Fallbacks{SiteName: cfg.SiteName, SiteAccent: cfg.SiteAccent}
	if err := settings.EnsureSiteDefaults(pool, fb); err != nil {
		log.Fatalf("站点默认设置初始化失败: %v", err)
	}
	ftsOk := db.EnsureFTS(pool) && cfg.FTSEnabled

	// 5. 老库迁移：明文正文 → 密文 BLOB（幂等）
	if err := db.MigrateLegacyPlaintext(pool, masterKey); err != nil {
		log.Fatalf("老库迁移失败: %v", err)
	}

	// 6. FTS 与正文不一致时自愈
	ftsCount, _ := db.FTSCount(pool)
	postCount, _ := db.PostCount(pool)
	if ftsOk && ftsCount != postCount {
		if err := db.RebuildFTS(pool, true, masterKey); err != nil {
			log.Printf("FTS 重建失败: %v", err)
		}
	}

	// 7. 种子示例内容（首次启动且无文章）
	if err := db.SeedDemoContent(pool, masterKey); err != nil {
		log.Fatalf("种子内容写入失败: %v", err)
	}

	// 8. 点赞 IP 哈希保留期清理（30 天）
	db.PurgeOldIPHashes(pool)

	// 9. 进程重启：残留的迁移任务标记为中断
	db.RecoverInterruptedJobs(pool)

	// 10. 上传/缓存目录就位（新装首启即存在，df 空间探测与迁移预检可用）+ TG 缓存裁剪到上限
	if err := os.MkdirAll(cfg.UploadDir, 0o755); err != nil {
		log.Fatalf("上传目录初始化失败: %v", err)
	}
	handlers.EvictCacheToCap(cfg)

	// 构建 handler 集合
	h := &handlers.Handler{DB: pool, Cfg: cfg, MasterKey: masterKey}
	admin := handlers.NewAdmin(h)

	// 路由
	mux := http.NewServeMux()

	// ---------- 公开 API ----------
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

	// ---------- 管理端会话（公开：login / first-run / setup-first / passkeys/login/*） ----------
	mux.HandleFunc("POST /api/admin/login", admin.Login)
	mux.HandleFunc("GET /api/admin/first-run", admin.FirstRun)
	mux.HandleFunc("POST /api/admin/setup-first", admin.SetupFirst)
	mux.HandleFunc("POST /api/admin/passkeys/login/start", admin.PasskeyLoginStart)
	mux.HandleFunc("POST /api/admin/passkeys/login/finish", admin.PasskeyLoginFinish)

	// 需要会话的管理端路由
	auth := admin.RequireAuth
	mux.HandleFunc("POST /api/admin/logout", auth(admin.Logout))
	mux.HandleFunc("GET /api/admin/me", auth(admin.Me))

	// 安全密钥（WebAuthn）：注册/列表需会话；登录公开（见上）
	mux.HandleFunc("GET /api/admin/passkeys", auth(admin.PasskeysList))
	mux.HandleFunc("POST /api/admin/passkeys/register/start", auth(admin.PasskeyRegisterStart))
	mux.HandleFunc("POST /api/admin/passkeys/register/finish", auth(admin.PasskeyRegisterFinish))
	mux.HandleFunc("DELETE /api/admin/passkeys/{credential_id}", auth(admin.PasskeyDelete))

	// 管理端文章
	mux.HandleFunc("GET /api/admin/posts", auth(admin.AdminListPosts))
	mux.HandleFunc("POST /api/admin/posts", auth(admin.AdminCreatePost))
	mux.HandleFunc("GET /api/admin/posts/{id}", auth(admin.AdminGetPost))
	mux.HandleFunc("PUT /api/admin/posts/{id}", auth(admin.AdminUpdatePost))
	mux.HandleFunc("DELETE /api/admin/posts/{id}", auth(admin.AdminDeletePost))
	mux.HandleFunc("POST /api/admin/posts/{id}/toggle-publish", auth(admin.TogglePublish))
	mux.HandleFunc("POST /api/admin/preview", auth(admin.AdminPreview))

	// 统计 / 密码 / 分类
	mux.HandleFunc("GET /api/admin/stats", auth(admin.AdminStats))
	mux.HandleFunc("POST /api/admin/password", auth(admin.ChangePassword))
	mux.HandleFunc("GET /api/admin/categories", auth(admin.AdminListCategories))
	mux.HandleFunc("POST /api/admin/categories", auth(admin.AdminCreateCategory))
	mux.HandleFunc("PUT /api/admin/categories/{id}", auth(admin.AdminRenameCategory))
	mux.HandleFunc("DELETE /api/admin/categories/{id}", auth(admin.AdminDeleteCategory))

	// 设置 / 存储 / 域名 / 上传
	mux.HandleFunc("GET /api/admin/settings", auth(admin.AdminSettingsGet))
	mux.HandleFunc("PUT /api/admin/settings", auth(admin.AdminSettingsPut))
	mux.HandleFunc("POST /api/admin/settings/test-telegram", auth(admin.TestTelegram))
	mux.HandleFunc("GET /api/admin/tg-proxy", auth(admin.TgProxyGet))
	mux.HandleFunc("PUT /api/admin/tg-proxy", auth(admin.TgProxyPut))
	mux.HandleFunc("DELETE /api/admin/tg-proxy", auth(admin.TgProxyDelete))
	mux.HandleFunc("POST /api/admin/tg-proxy/probe", auth(admin.TgProxyProbe))
	mux.HandleFunc("POST /api/admin/xray/install", auth(admin.XrayInstall))
	mux.HandleFunc("POST /api/admin/xray/uninstall", auth(admin.XrayUninstall))
	mux.HandleFunc("GET /api/admin/storage/stats", auth(admin.StorageStats))
	mux.HandleFunc("GET /api/admin/storage/jobs", auth(admin.StorageJobs))
	mux.HandleFunc("POST /api/admin/storage/preflight", auth(admin.StoragePreflight))
	mux.HandleFunc("POST /api/admin/storage/migrate", auth(admin.StorageMigrate))
	mux.HandleFunc("POST /api/admin/storage/jobs/{id}/cancel", auth(admin.StorageCancelJob))
	mux.HandleFunc("POST /api/admin/uploads", auth(admin.Upload))
	mux.HandleFunc("GET /api/admin/domain", auth(admin.DomainGet))
	mux.HandleFunc("PUT /api/admin/domain", auth(admin.DomainPut))
	mux.HandleFunc("POST /api/admin/domain/preview", auth(admin.DomainPreview))
	mux.HandleFunc("POST /api/admin/domain/apply", auth(admin.DomainApply))

	// 公共媒体（解密返回，无需会话）
	mux.HandleFunc("GET /api/media/{name}", admin.MediaGet)

	// ---------- 静态托管 ----------
	// /admin → 管理员面板（目录自带 index.html，301 到 /admin/，与 Rust ServeDir 一致）
	staticDir := cfg.StaticDir
	adminDir := staticDir + "/admin"
	sharedDir := staticDir + "/shared"
	blogDir := staticDir + "/blog"

	mux.HandleFunc("/admin", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/admin/", http.StatusMovedPermanently)
	})
	mux.HandleFunc("/shared", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/shared/", http.StatusMovedPermanently)
	})
	mux.Handle("/admin/", http.StripPrefix("/admin", http.FileServer(http.Dir(adminDir))))
	mux.Handle("/shared/", http.StripPrefix("/shared", http.FileServer(http.Dir(sharedDir))))
	// 其余路径全部落到博客前台（/ → blog/index.html，/post.html?slug=… 等）
	mux.Handle("/", http.FileServer(http.Dir(blogDir)))

	bind := cfg.Bind
	log.Printf("博客后端启动，监听 http://%s", bind)
	if err := http.ListenAndServe(bind, mux); err != nil {
		log.Fatalf("服务器启动失败: %v", err)
	}
}
