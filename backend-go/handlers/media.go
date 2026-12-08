package handlers

// 媒体与正文的 Telegram/磁盘双后端加密存储 + 上传 + TG 镜像。
// 对应 Rust storage.rs + modules/uploads.rs + admin/posts.rs 的镜像钩子。
//
// - 磁盘模式：密文 .bin 存 <upload_dir>/<sha256>.bin
// - Telegram 模式：密文先入 <upload_dir>/cache/<sha256>.bin，再 sendDocument 发到 TG；
//   读取优先本地缓存，缓存缺失 getFile 回源（回填缓存）
// - 两种模式对外都是 /api/media/<sha256>.<ext>
// - 正文密文异步镜像到 TG（best-effort），file_id 记 posts.tg_file_id

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"blog-backend-go/config"
	"blog-backend-go/crypto"
	"blog-backend-go/settings"
)

// TG 上限（与 Rust storage 一致）。
const (
	tgDownloadMax = 20 * 1024 * 1024 // getFile 回源上限
	tgUploadMax   = 50 * 1024 * 1024 // sendDocument 上传上限
)

// StoredMedia 存储结果。
type StoredMedia struct {
	Sha256      string `json:"sha256"`
	URL         string `json:"url"`
	ContentType string `json:"content_type"`
	Size        int    `json:"size"`
}

// extOf content-type → 扩展名（不支持 → nil）。
func extOf(contentType string) *string {
	m := map[string]string{
		"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif",
		"image/webp": "webp", "image/avif": "avif",
		"video/mp4": "mp4", "video/webm": "webm",
	}
	if e, ok := m[contentType]; ok {
		return &e
	}
	return nil
}

// mediaLimit 类型分档：图片 ≤8MB；视频 ≤19MB（为 20MB 的 TG getFile 上限留余量）。
func mediaLimit(contentType string) (string, int64) {
	if strings.HasPrefix(contentType, "video/") {
		return "视频", 19 * 1024 * 1024
	}
	return "图片", 8 * 1024 * 1024
}

// storeMedia 存储一张媒体（已校验 content-type、大小）。
func (a *AdminHandlers) storeMedia(data []byte, contentType string) (StoredMedia, error) {
	ext := extOf(contentType)
	if ext == nil {
		return StoredMedia{}, badReq("仅支持 PNG / JPEG / GIF / WebP / AVIF 图片与 MP4 / WebM 视频")
	}
	kindLabel, limit := mediaLimit(contentType)
	if int64(len(data)) > limit {
		return StoredMedia{}, badReq(fmt.Sprintf("单个%s不能超过 %dMB", kindLabel, limit/1024/1024))
	}
	sha := crypto.SHA256Hex(data)

	// 幂等：同 sha 已存在则直接复用
	var exists string
	err := a.DB.QueryRow("SELECT sha256 FROM media WHERE sha256 = ?", sha).Scan(&exists)
	if err == nil {
		return StoredMedia{
			Sha256: sha, URL: "/api/media/" + sha + "." + *ext,
			ContentType: contentType, Size: len(data),
		}, nil
	}

	key := crypto.MediaKey(a.MasterKey)
	cipher, err := crypto.Encrypt(key, data)
	if err != nil {
		return StoredMedia{}, internalErr("encrypt: " + err.Error())
	}
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})

	_ = os.MkdirAll(uploadRoot(a.Cfg), 0o755)
	_ = os.MkdirAll(cacheDir(a.Cfg), 0o755)

	var storage, reference string
	if s.StorageMode == "telegram" {
		if s.TGBotToken == "" || s.TGChatID == "" {
			return StoredMedia{}, badReq("Telegram 存储未配置 Bot Token / Chat ID")
		}
		// 先写本地缓存（加密），TG 失败不丢图；写完裁剪到缓存上限
		if err := writeCache(a.Cfg, sha, cipher); err != nil {
			return StoredMedia{}, internalErr(err.Error())
		}
		fileID, messageID, err := a.tgSendDocument(s.TGBotToken, s.TGChatID, sha+".bin", cipher, "blog-media:"+sha)
		if err != nil {
			_ = os.Remove(cacheFile(a.Cfg, sha))
			return StoredMedia{}, err
		}
		appendJournal(a.Cfg, map[string]any{
			"kind": "media", "sha256": sha, "file_id": fileID, "message_id": messageID, "ts": unixNow(),
		})
		storage, reference = "telegram", fmt.Sprintf("%s:%d", fileID, messageID)
	} else {
		if err := os.WriteFile(diskFile(a.Cfg, sha), cipher, 0o644); err != nil {
			return StoredMedia{}, internalErr(err.Error())
		}
		storage, reference = "disk", sha+".bin"
	}

	if _, err := a.DB.Exec("INSERT INTO media (sha256, content_type, size, storage, ref) VALUES (?, ?, ?, ?, ?)",
		sha, contentType, len(data), storage, reference); err != nil {
		return StoredMedia{}, err
	}
	return StoredMedia{
		Sha256: sha, URL: "/api/media/" + sha + "." + *ext,
		ContentType: contentType, Size: len(data),
	}, nil
}

// fetchMedia 读取并解密一张媒体；返回 (明文, content_type)。
func (a *AdminHandlers) fetchMedia(sha string) ([]byte, string, error) {
	if len(sha) != 64 || !isHexAny(sha) {
		return nil, "", notFoundErr()
	}
	var storage, reference string
	err := a.DB.QueryRow("SELECT storage, ref FROM media WHERE sha256 = ?", sha).Scan(&storage, &reference)
	if err != nil {
		return nil, "", notFoundErr()
	}

	var cipher []byte
	if storage == "disk" {
		b, err := os.ReadFile(diskFile(a.Cfg, sha))
		if err != nil {
			return nil, "", goneErr()
		}
		cipher = b
	} else {
		// telegram：先本地缓存，miss 再 getFile 回源并回填
		if b, err := os.ReadFile(cacheFile(a.Cfg, sha)); err == nil {
			touchCache(a.Cfg, sha)
			cipher = b
		} else {
			s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
			fileID, _, _ := strings.Cut(reference, ":")
			if s.TGBotToken == "" || fileID == "" {
				return nil, "", goneErr()
			}
			b, err := a.tgDownload(s.TGBotToken, fileID)
			if err != nil {
				return nil, "", err
			}
			_ = writeCache(a.Cfg, sha, b)
			cipher = b
		}
	}

	plain, err := crypto.Decrypt(crypto.MediaKey(a.MasterKey), cipher)
	if err != nil {
		return nil, "", internalErr("decrypt: " + err.Error())
	}
	var contentType string
	if err := a.DB.QueryRow("SELECT content_type FROM media WHERE sha256 = ?", sha).Scan(&contentType); err != nil {
		return nil, "", notFoundErr()
	}
	return plain, contentType, nil
}

func isHexAny(s string) bool {
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

// ---------- 缓存 / 磁盘文件路径 ----------

// diskFile 磁盘模式密文路径 <upload_dir>/<sha>.bin。
func diskFile(cfg *config.Config, sha string) string {
	return filepath.Join(uploadRoot(cfg), sha+".bin")
}

// cacheFile TG 缓存路径 <upload_dir>/cache/<sha>.bin。
func cacheFile(cfg *config.Config, sha string) string {
	return filepath.Join(cacheDir(cfg), sha+".bin")
}

// writeCache 写缓存并立即裁剪到上限（TG 模式下缓存无限增长会撑爆小盘）。
func writeCache(cfg *config.Config, sha string, cipher []byte) error {
	if err := os.MkdirAll(cacheDir(cfg), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(cacheFile(cfg, sha), cipher, 0o644); err != nil {
		return err
	}
	EvictCacheToCap(cfg)
	return nil
}

// touchCache 读命中时刷新缓存 mtime（LRU）。
func touchCache(cfg *config.Config, sha string) {
	path := cacheFile(cfg, sha)
	if _, err := os.Stat(path); err == nil {
		now := time.Now()
		_ = os.Chtimes(path, now, now)
	}
}

// ---------- vault.jsonl 操作日志 ----------

// unixNow Unix 秒（journal ts 字段）。
func unixNow() int64 { return time.Now().Unix() }

// vaultMaxBytes 单代日志上限：BLOG_VAULT_MAX_MB（1–100）覆盖，默认 10MB。
func vaultMaxBytes() int64 {
	if v := strings.TrimSpace(os.Getenv("BLOG_VAULT_MAX_MB")); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return clamp(n, 1, 100) * 1024 * 1024
		}
	}
	return 10 * 1024 * 1024
}

// appendJournal 追加一行 JSON 到 vault.jsonl（超过上限轮转为 .1；尽力而为）。
func appendJournal(cfg *config.Config, line map[string]any) {
	dir := filepath.Dir(uploadRoot(cfg))
	if dir == "" || dir == "." {
		dir = "."
	}
	path := filepath.Join(dir, "vault.jsonl")
	if info, err := os.Stat(path); err == nil && info.Size() > vaultMaxBytes() {
		_ = os.Rename(path, path+".1")
	}
	raw, err := json.Marshal(line)
	if err != nil {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(raw, '\n'))
}

// ---------- TG 镜像（发布/更新/删除文章） ----------

// spawnPostMirror 把正文密文异步镜像到 TG（best-effort，绝不阻塞保存）。
func (a *AdminHandlers) spawnPostMirror(postID int64, slug string, cipher []byte) {
	go func() {
		updated := "unknown"
		_ = a.DB.QueryRow("SELECT updated_at FROM posts WHERE id = ?", postID).Scan(&updated)
		a.mirrorPostToTelegram(postID, slug, updated, cipher)
	}()
}

// mirrorPostToTelegram 重试 [0,2,6]s 发送密文；成功置 tg_synced=1，否则置 0 并记 journal。
func (a *AdminHandlers) mirrorPostToTelegram(postID int64, slug, updated string, cipher []byte) {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	if s.TGBotToken == "" || s.TGChatID == "" {
		_, _ = a.DB.Exec("UPDATE posts SET tg_synced = 0 WHERE id = ?", postID)
		return
	}
	var lastErr error
	for _, delay := range []time.Duration{0, 2 * time.Second, 6 * time.Second} {
		if delay > 0 {
			time.Sleep(delay)
		}
		fileID, messageID, err := a.tgSendDocument(s.TGBotToken, s.TGChatID, "post-"+slug+".enc", cipher,
			fmt.Sprintf("blog-post:%s:%s", slug, updated))
		if err == nil {
			_, _ = a.DB.Exec("UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?",
				fileID, messageID, postID)
			appendJournal(a.Cfg, map[string]any{
				"kind": "post", "slug": slug, "file_id": fileID, "message_id": messageID,
				"updated_at": updated, "ts": unixNow(),
			})
			return
		}
		lastErr = err
	}
	_, _ = a.DB.Exec("UPDATE posts SET tg_synced = 0 WHERE id = ?", postID)
	errMsg := "telegram mirror failed"
	if lastErr != nil {
		errMsg = lastErr.Error()
	}
	appendJournal(a.Cfg, map[string]any{
		"kind": "post", "slug": slug, "error": errMsg, "updated_at": updated, "ts": unixNow(),
	})
}

// deletePostFromTelegram 删除文章时同步删除 TG 里的密文（best-effort；调用方需在删行前取好 message_id）。
func (a *AdminHandlers) deletePostFromTelegram(messageID int64) {
	if messageID <= 0 {
		return
	}
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	if s.TGBotToken == "" || s.TGChatID == "" {
		return
	}
	_ = a.tgDeleteMessage(s.TGBotToken, s.TGChatID, messageID)
}

// ---------- 管理端端点 ----------

// Upload POST /api/admin/uploads —— multipart 上传（字段 file）。
func (a *AdminHandlers) Upload(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("multipart 解析失败：%v", err))
		return
	}
	var data []byte
	var contentType string
	if r.MultipartForm != nil {
		for name, hdrs := range r.MultipartForm.File {
			if name != "file" || len(hdrs) == 0 {
				continue
			}
			f, err := hdrs[0].Open()
			if err != nil {
				writeErr(w, http.StatusBadRequest, fmt.Sprintf("读取上传内容失败：%v", err))
				return
			}
			contentType = hdrs[0].Header.Get("Content-Type")
			data, err = readAllLimited(f, 20<<20)
			f.Close()
			if err != nil {
				writeErr(w, http.StatusBadRequest, fmt.Sprintf("读取上传内容失败：%v", err))
				return
			}
		}
	}
	if data == nil {
		writeErr(w, http.StatusBadRequest, "缺少文件字段（file）")
		return
	}
	stored, err := a.storeMedia(data, contentType)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "url": stored.URL, "sha256": stored.Sha256,
		"content_type": stored.ContentType, "size": stored.Size,
	})
}

// readAllLimited 读取至多 limit 字节（超限报错）。
func readAllLimited(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("内容超过 %dMB", limit/1024/1024)
	}
	return data, nil
}

// MediaGet GET /api/media/{name} —— 解密回源（磁盘直读；TG 走缓存/ getFile）。
func (a *AdminHandlers) MediaGet(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	idx := strings.LastIndex(name, ".")
	if idx <= 0 {
		notFound(w)
		return
	}
	sha := name[:idx]
	plain, contentType, err := a.fetchMedia(sha)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	etag := `"` + sha + `"`
	w.Header().Set("ETag", etag)
	if match := r.Header.Get("If-None-Match"); match != "" && strings.Contains(match, sha) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(plain)
}
