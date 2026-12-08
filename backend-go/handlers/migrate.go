package handlers

// 管理端「数据迁移」：磁盘 ↔ Telegram 双向迁移（媒体），以及文章密文镜像补齐。
// 对应 Rust modules/migrate.rs。
//
// - 每一步「先写新 → 校验 → 翻转 storage 字段 → 删旧」，可断点续跑、幂等
// - 一次只允许一个任务在跑；进度写 migration_jobs 表
// - 媒体→磁盘 需 可用空间 ≥ 待迁字节 + 512MB 余量；TG 不接受的文件（>20MB）标 skipped
// - 进程重启时启动自检把残留 running 任务标记 failed（见 db 层）
// - 支持取消：任务在下一个文件边界停止

import (
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"

	"blog-backend-go/crypto"
	"blog-backend-go/settings"
)

// 迁移到磁盘时要求的安全余量（在待迁字节之上额外保留）。
const diskReserveBytes int64 = 512 * 1024 * 1024

// migrationKinds 合法迁移类型。
func validKind(kind string) bool {
	return kind == "media_to_tg" || kind == "media_to_disk" || kind == "posts_mirror"
}

// exclusionNotes 该方向「不迁移」的静态说明（预检响应与文档共用）。
func exclusionNotes(kind string) []string {
	switch kind {
	case "media_to_tg":
		return []string{
			"单文件 > 20MB（TG Bot API getFile 回源上限，迁过去也读不出来）——保留在磁盘并跳过",
			"vault.jsonl 操作日志、磁盘上的 SQLite 数据库、posts_fts 全文索引、secret.key 主密钥 —— 本就不迁移",
			"文章正文密文（content_cipher）不在本任务搬运；TG 里的文章镜像只是副本",
			"likes / 分类 / 标签 / sessions —— 结构性数据不纳入迁移",
			"迁移期间产生的缓存会在迁移后清理并受 LRU 上限约束",
		}
	case "media_to_disk":
		return []string{
			"单文件 > 20MB（TG Bot API getFile 上限，无法回源）——跳过，只能留在 TG 或手动删",
			"TG 里的文章密文镜像消息不会回搬；本任务只搬媒体文件",
			"没有 TG 凭据时只能迁移本地缓存命中的项，其余会失败",
			"vault.jsonl 日志、数据库、secret.key —— 本就不迁移",
		}
	default:
		return []string{
			"本任务只向上补齐文章密文副本，不会搬走本地 content_cipher（本地始终是主库）",
			"单篇正文 > 50MB（TG Bot API sendDocument 上限）——跳过",
			"TG 中孤儿镜像消息（本地文章已删但 TG 还在）不会被本任务清理",
			"媒体文件不在本任务范围，见上面两个媒体迁移",
		}
	}
}

// candidate 待迁移候选项。
type candidate struct {
	ID         string // sha256（媒体）或 post id 字符串（文章）
	Label      string // 展示用短标识
	Bytes      int64
	Migratable bool
	SkipReason string
}

// gatherCandidates 汇总候选项（不落地任何改动）。
func (a *AdminHandlers) gatherCandidates(kind string) ([]candidate, error) {
	switch kind {
	case "media_to_tg", "media_to_disk":
		storage := "disk"
		if kind == "media_to_disk" {
			storage = "telegram"
		}
		rows, err := a.DB.Query("SELECT sha256, size FROM media WHERE storage = ? ORDER BY id", storage)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var out []candidate
		for rows.Next() {
			var sha string
			var size int64
			if err := rows.Scan(&sha, &size); err != nil {
				return nil, err
			}
			label := sha
			if len(label) > 8 {
				label = label[:8]
			}
			label += "…"
			out = append(out, candidate{
				ID: sha, Label: label, Bytes: size,
				Migratable: size <= tgDownloadMax,
				SkipReason: "超过 TG Bot API 回源上限（20MB），迁移后无法读取",
			})
		}
		return out, nil
	case "posts_mirror":
		rows, err := a.DB.Query("SELECT id, slug, COALESCE(LENGTH(content_cipher), 0) FROM posts WHERE tg_synced = 0 ORDER BY id")
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var out []candidate
		for rows.Next() {
			var id int64
			var slug string
			var size int64
			if err := rows.Scan(&id, &slug, &size); err != nil {
				return nil, err
			}
			short := slug
			runes := []rune(short)
			if len(runes) > 32 {
				short = string(runes[:32])
			}
			out = append(out, candidate{
				ID: fmt.Sprintf("%d", id), Label: fmt.Sprintf("#%d %s", id, short), Bytes: size,
				Migratable: size <= tgUploadMax,
				SkipReason: "单篇正文超过 TG Bot API sendDocument 上限（50MB）",
			})
		}
		return out, nil
	default:
		return nil, badReq("未知迁移类型")
	}
}

// preflight 预检结果。
type preflight struct {
	TotalItems       int64
	EligibleItems    int64
	SkippedItems     int64
	TotalBytes       int64
	EligibleBytes    int64
	SkippedBytes     int64
	DiskTotalBytes   *int64
	DiskFreeBytes    *int64
	DiskNeededBytes  *int64
	DiskReserveBytes int64
	DiskOK           bool
	TGConfigured     bool
	OKToProceed      bool
	Messages         []string
	Skipped          []map[string]any
	Excludes         []string
}

// computePreflight 计算预检（只读）。
func (a *AdminHandlers) computePreflight(kind string) (preflight, error) {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	candidates, err := a.gatherCandidates(kind)
	if err != nil {
		return preflight{}, err
	}
	tgConfigured := s.TGBotToken != "" && s.TGChatID != ""

	var totalItems, totalBytes, eligibleItems, eligibleBytes int64
	for _, c := range candidates {
		totalItems++
		totalBytes += c.Bytes
		if c.Migratable {
			eligibleItems++
			eligibleBytes += c.Bytes
		}
	}
	skippedItems := totalItems - eligibleItems
	skippedBytes := totalBytes - eligibleBytes

	messages := []string{}
	ok := true

	if kind != "media_to_disk" && !tgConfigured {
		ok = false
		messages = append(messages, "Telegram 未配置 Bot Token / Chat ID：请先在「图片与正文存储」里配置")
	}
	if kind == "media_to_disk" && !tgConfigured {
		messages = append(messages, "Telegram 未配置：只能迁移本地缓存已命中的项，其余将失败；建议先配置 TG")
	}

	// 磁盘空间（只对 TG→磁盘 硬约束）
	var diskNeeded *int64
	if kind == "media_to_disk" {
		needed := eligibleBytes + eligibleBytes/100 // +1% 校验开销
		diskNeeded = &needed
	}
	total, free, hasSpace := diskSpace(uploadRoot(a.Cfg))
	var totalOut, freeOut *int64
	if hasSpace {
		t, f := total, free
		totalOut, freeOut = &t, &f
	}
	diskOK := true
	if diskNeeded != nil {
		if freeOut != nil {
			diskOK = *freeOut >= *diskNeeded+diskReserveBytes
			if !diskOK {
				ok = false
				messages = append(messages, fmt.Sprintf(
					"磁盘空间不足：需回搬约 %s（待迁媒体 %s）｜探测到剩余 %s / 共 %s；至少需要再留 512MB 余量。请先媒体→TG 释放磁盘，或清理后再试",
					fmtBytes(*diskNeeded+diskReserveBytes), fmtBytes(*diskNeeded),
					fmtBytes(*freeOut), fmtBytes(*totalOut)))
			} else {
				messages = append(messages, fmt.Sprintf(
					"磁盘空间充足：需回搬约 %s｜探测到剩余 %s / 共 %s（另保留 512MB 余量）",
					fmtBytes(*diskNeeded), fmtBytes(*freeOut), fmtBytes(*totalOut)))
			}
		} else {
			diskOK = false
			ok = false
			messages = append(messages, "无法自动检测磁盘可用空间（df 不可用），为安全起见不允许开始迁移；请修复检测环境后重试")
		}
	} else if freeOut != nil && *freeOut < 1024*1024*1024 {
		messages = append(messages, fmt.Sprintf(
			"提示：探测到磁盘剩余 %s / 共 %s，偏紧，建议关注（本方向迁移本身不额外占盘，缓存有 LRU 上限）",
			fmtBytes(*freeOut), fmtBytes(*totalOut)))
	}

	if skippedItems > 0 {
		messages = append(messages, fmt.Sprintf("将跳过 %d 项（合计 %s），原因见下方列表", skippedItems, fmtBytes(skippedBytes)))
	}
	if kind == "media_to_tg" {
		messages = append(messages, "迁移成功后会立即清理对应本地缓存，磁盘占用只会减少")
	}

	skipped := []map[string]any{}
	count := 0
	for _, c := range candidates {
		if c.Migratable {
			continue
		}
		if count >= 20 {
			break
		}
		skipped = append(skipped, map[string]any{"id": c.Label, "size": c.Bytes, "reason": c.SkipReason})
		count++
	}

	return preflight{
		TotalItems: totalItems, EligibleItems: eligibleItems, SkippedItems: skippedItems,
		TotalBytes: totalBytes, EligibleBytes: eligibleBytes, SkippedBytes: skippedBytes,
		DiskTotalBytes: totalOut, DiskFreeBytes: freeOut, DiskNeededBytes: diskNeeded,
		DiskReserveBytes: diskReserveBytes, DiskOK: diskOK,
		TGConfigured: tgConfigured, OKToProceed: ok,
		Messages: messages, Skipped: skipped, Excludes: exclusionNotes(kind),
	}, nil
}

// preflightJSON 转响应体。
func (p preflight) toJSON() map[string]any {
	return map[string]any{
		"total_items":        p.TotalItems,
		"eligible_items":     p.EligibleItems,
		"skipped_items":      p.SkippedItems,
		"total_bytes":        p.TotalBytes,
		"eligible_bytes":     p.EligibleBytes,
		"skipped_bytes":      p.SkippedBytes,
		"disk_total_bytes":   p.DiskTotalBytes,
		"disk_free_bytes":    p.DiskFreeBytes,
		"disk_needed_bytes":  p.DiskNeededBytes,
		"disk_reserve_bytes": p.DiskReserveBytes,
		"disk_ok":            p.DiskOK,
		"tg_configured":      p.TGConfigured,
		"ok_to_proceed":      p.OKToProceed,
		"messages":           p.Messages,
		"skipped":            p.Skipped,
		"excludes":           p.Excludes,
	}
}

// fmtBytes 人类可读字节数（与 Rust fmt_bytes 一致）。
func fmtBytes(n int64) string {
	const kb int64 = 1024
	const mb = 1024 * kb
	const gb = 1024 * mb
	switch {
	case n >= gb:
		return fmt.Sprintf("%.2f GB", float64(n)/float64(gb))
	case n >= mb:
		return fmt.Sprintf("%.1f MB", float64(n)/float64(mb))
	case n >= kb:
		return fmt.Sprintf("%.1f KB", float64(n)/float64(kb))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

// runningJobs 当前运行中任务数。
func (a *AdminHandlers) runningJobs() (int64, error) {
	var n int64
	err := a.DB.QueryRow("SELECT COUNT(*) FROM migration_jobs WHERE status = 'running'").Scan(&n)
	return n, err
}

// StoragePreflight POST /api/admin/storage/preflight —— 迁移前预检（只读）。
func (a *AdminHandlers) StoragePreflight(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Kind string `json:"kind"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	kind := strings.TrimSpace(input.Kind)
	if !validKind(kind) {
		writeErr(w, http.StatusBadRequest, "未知迁移类型")
		return
	}
	running, err := a.runningJobs()
	if err != nil {
		dbErr(w, err)
		return
	}
	if running > 0 {
		writeErr(w, http.StatusConflict, "已有迁移任务在运行，请等待其完成或先取消")
		return
	}
	pf, err := a.computePreflight(kind)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, pf.toJSON())
}

// StorageMigrate POST /api/admin/storage/migrate —— 发起迁移（一次一个；先硬校验再启动）。
func (a *AdminHandlers) StorageMigrate(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Kind string `json:"kind"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	kind := strings.TrimSpace(input.Kind)
	if !validKind(kind) {
		writeErr(w, http.StatusBadRequest, "未知迁移类型")
		return
	}
	direction := "to_telegram"
	if kind == "media_to_disk" {
		direction = "to_disk"
	}

	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	if kind != "media_to_disk" && (s.TGBotToken == "" || s.TGChatID == "") {
		writeErr(w, http.StatusBadRequest, "Telegram 未配置 Bot Token / Chat ID，无法迁移到 TG")
		return
	}

	pf, err := a.computePreflight(kind)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	if !pf.OKToProceed {
		writeErr(w, http.StatusBadRequest, "预检未通过："+strings.Join(pf.Messages, "；"))
		return
	}

	running, err := a.runningJobs()
	if err != nil {
		dbErr(w, err)
		return
	}
	if running > 0 {
		writeErr(w, http.StatusConflict, "已有迁移任务在运行，请等待其完成或先取消")
		return
	}

	res, err := a.DB.Exec("INSERT INTO migration_jobs (kind, direction, total, bytes_total) VALUES (?, ?, ?, ?)",
		kind, direction, pf.TotalItems, pf.TotalBytes)
	if err != nil {
		dbErr(w, err)
		return
	}
	jobID, _ := res.LastInsertId()

	go a.runMigrationJob(jobID, kind)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"job_id":         jobID,
		"total":          pf.TotalItems,
		"eligible_items": pf.EligibleItems,
		"skipped_items":  pf.SkippedItems,
		"total_bytes":    pf.TotalBytes,
	})
}

// runMigrationJob 任务入口：出错置 failed + journal。
func (a *AdminHandlers) runMigrationJob(jobID int64, kind string) {
	var runErr error
	switch kind {
	case "media_to_tg":
		runErr = a.migrateMediaToTG(jobID)
	case "media_to_disk":
		runErr = a.migrateMediaToDisk(jobID)
	default:
		runErr = a.migratePostsMirror(jobID)
	}
	if runErr != nil {
		_, _ = a.DB.Exec("UPDATE migration_jobs SET status = 'failed', last_error = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'",
			runErr.Error(), jobID)
		appendJournal(a.Cfg, map[string]any{"kind": "migration", "job": jobID, "error": runErr.Error()})
	}
}

// jobStopRequested 任务是否被取消（或外部改写状态）。
func (a *AdminHandlers) jobStopRequested(jobID int64) bool {
	var status string
	err := a.DB.QueryRow("SELECT status FROM migration_jobs WHERE id = ?", jobID).Scan(&status)
	if err != nil {
		return true // 任务行没了：停止
	}
	return status != "running"
}

// jobTick 记一次成功/失败（bytes 计入 bytes_done）。
func (a *AdminHandlers) jobTick(jobID int64, ok bool, errMsg string, bytes int64) {
	if ok {
		_, _ = a.DB.Exec("UPDATE migration_jobs SET done = done + 1, bytes_done = bytes_done + ?, updated_at = datetime('now') WHERE id = ?",
			bytes, jobID)
	} else {
		if errMsg == "" {
			errMsg = "未知错误"
		}
		_, _ = a.DB.Exec("UPDATE migration_jobs SET failed = failed + 1, bytes_done = bytes_done + ?, last_error = ?, updated_at = datetime('now') WHERE id = ?",
			bytes, errMsg, jobID)
	}
}

// jobSkip 记一次跳过。
func (a *AdminHandlers) jobSkip(jobID int64, bytes int64) {
	_, _ = a.DB.Exec("UPDATE migration_jobs SET skipped = skipped + 1, bytes_done = bytes_done + ?, updated_at = datetime('now') WHERE id = ?",
		bytes, jobID)
}

// jobFinish 收尾：failed>0 → failed，否则 done（不覆盖 cancelled）。
func (a *AdminHandlers) jobFinish(jobID int64) {
	var failed int64
	_ = a.DB.QueryRow("SELECT failed FROM migration_jobs WHERE id = ?", jobID).Scan(&failed)
	status := "done"
	if failed > 0 {
		status = "failed"
	}
	_, _ = a.DB.Exec("UPDATE migration_jobs SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'",
		status, jobID)
}

// migrateMediaToTG 媒体：磁盘 → TG（写缓存 → send → getFile 校验 → 翻转 → 删盘+缓存）。
func (a *AdminHandlers) migrateMediaToTG(jobID int64) error {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	rows, err := a.DB.Query("SELECT sha256, size FROM media WHERE storage = 'disk' ORDER BY id")
	if err != nil {
		return err
	}
	type item struct {
		sha  string
		size int64
	}
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.sha, &it.size); err != nil {
			rows.Close()
			return err
		}
		items = append(items, it)
	}
	rows.Close()

	for _, it := range items {
		if a.jobStopRequested(jobID) {
			return nil
		}
		if it.size > tgDownloadMax {
			a.jobSkip(jobID, it.size)
			continue
		}
		cipher, err := os.ReadFile(diskFile(a.Cfg, it.sha))
		if err != nil {
			a.jobTick(jobID, false, fmt.Sprintf("磁盘文件缺失：%s", it.sha), it.size)
			continue
		}
		if err := writeCache(a.Cfg, it.sha, cipher); err != nil {
			a.jobTick(jobID, false, fmt.Sprintf("写缓存失败：%v", err), it.size)
			continue
		}
		cachePath := cacheFile(a.Cfg, it.sha)
		fileID, messageID, err := a.tgSendDocument(s.TGBotToken, s.TGChatID, it.sha+".bin", cipher, "blog-media:"+it.sha)
		if err != nil {
			_ = os.Remove(cachePath)
			a.jobTick(jobID, false, err.Error(), it.size)
			continue
		}
		// getFile 校验可下载
		if _, err := a.tgCallAs(s.TGBotToken, "getFile", map[string]string{"file_id": fileID}); err != nil {
			_ = os.Remove(cachePath)
			a.jobTick(jobID, false, "getFile 校验失败", it.size)
			continue
		}
		if _, err := a.DB.Exec("UPDATE media SET storage = 'telegram', ref = ? WHERE sha256 = ? AND storage = 'disk'",
			fmt.Sprintf("%s:%d", fileID, messageID), it.sha); err != nil {
			return err
		}
		_ = os.Remove(diskFile(a.Cfg, it.sha))
		// 上 TG 之后本地不再保留副本（缓存有 LRU 兜底），磁盘只会变小
		_ = os.Remove(cachePath)
		appendJournal(a.Cfg, map[string]any{
			"kind": "migration", "dir": "media_to_tg", "sha256": it.sha,
			"file_id": fileID, "message_id": messageID,
		})
		a.jobTick(jobID, true, "", it.size)
	}
	EvictCacheToCap(a.Cfg)
	a.jobFinish(jobID)
	return nil
}

// migrateMediaToDisk 媒体：TG → 磁盘（缓存/getFile 取回 → 解密 sha256 校验 → 写盘 → 翻转 → 删 TG 消息尽力）。
func (a *AdminHandlers) migrateMediaToDisk(jobID int64) error {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	key := crypto.MediaKey(a.MasterKey)
	rows, err := a.DB.Query("SELECT sha256, ref, size FROM media WHERE storage = 'telegram' ORDER BY id")
	if err != nil {
		return err
	}
	type item struct {
		sha  string
		ref  string
		size int64
	}
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.sha, &it.ref, &it.size); err != nil {
			rows.Close()
			return err
		}
		items = append(items, it)
	}
	rows.Close()

	// 运行时再校验一次可用空间
	var remaining int64
	for _, it := range items {
		if it.size <= tgDownloadMax {
			remaining += it.size
		}
	}
	_, free, hasFree := diskSpace(uploadRoot(a.Cfg))
	if hasFree && free < remaining+diskReserveBytes {
		return badReq(fmt.Sprintf("磁盘空间不足：需 %s，可用 %s（含 512MB 余量不足）。请先清理或分批迁移",
			fmtBytes(remaining+diskReserveBytes), fmtBytes(free)))
	}

	for idx, it := range items {
		if a.jobStopRequested(jobID) {
			return nil
		}
		// 每 25 个文件复查一次余量
		if idx > 0 && idx%25 == 0 {
			if _, f, ok := diskSpace(uploadRoot(a.Cfg)); ok && f < diskReserveBytes {
				return badReq(fmt.Sprintf("迁移中止：磁盘只剩 %s，不足以安全继续（已完成的文件不会丢失，清理空间后可重新发起）", fmtBytes(f)))
			}
		}
		if it.size > tgDownloadMax {
			a.jobSkip(jobID, it.size)
			continue
		}
		var cipher []byte
		got := false
		if b, err := os.ReadFile(cacheFile(a.Cfg, it.sha)); err == nil {
			cipher, got = b, true
		} else {
			fileID, _, _ := strings.Cut(it.ref, ":")
			if fileID != "" && s.TGBotToken != "" {
				if b, err := a.tgDownload(s.TGBotToken, fileID); err == nil {
					cipher, got = b, true
				} else {
					a.jobTick(jobID, false, err.Error(), it.size)
				}
			}
		}
		if !got {
			continue
		}

		// 端到端校验：解密 → sha256(明文) 必须等于行主键
		plain, decErr := crypto.Decrypt(key, cipher)
		if decErr != nil || crypto.SHA256Hex(plain) != it.sha {
			a.jobTick(jobID, false, fmt.Sprintf("校验失败（sha256/解密不匹配）：%s", it.sha), it.size)
			continue
		}
		// 原子写磁盘
		tmp := diskFile(a.Cfg, fmt.Sprintf("%s.tmp-%d", it.sha, os.Getpid()))
		if err := os.WriteFile(tmp, cipher, 0o644); err != nil {
			a.jobTick(jobID, false, fmt.Sprintf("写磁盘失败：%v", err), it.size)
			continue
		}
		if err := os.Rename(tmp, diskFile(a.Cfg, it.sha)); err != nil {
			_ = os.Remove(tmp)
			a.jobTick(jobID, false, fmt.Sprintf("写磁盘失败：%v", err), it.size)
			continue
		}
		if _, err := a.DB.Exec("UPDATE media SET storage = 'disk', ref = ? WHERE sha256 = ? AND storage = 'telegram'",
			it.sha+".bin", it.sha); err != nil {
			return err
		}
		_ = os.Remove(cacheFile(a.Cfg, it.sha))
		// 尽力删 TG 消息（真正的「搬走」）
		if _, msgStr, ok := strings.Cut(it.ref, ":"); ok && msgStr != "" {
			if msgID, err := strconv.ParseInt(msgStr, 10, 64); err == nil && msgID > 0 && s.TGBotToken != "" {
				_ = a.tgDeleteMessage(s.TGBotToken, s.TGChatID, msgID)
			}
		}
		appendJournal(a.Cfg, map[string]any{"kind": "migration", "dir": "media_to_disk", "sha256": it.sha})
		a.jobTick(jobID, true, "", it.size)
	}
	a.jobFinish(jobID)
	return nil
}

// migratePostsMirror 文章密文镜像补齐：tg_synced = 0 → 重新 sendDocument，成功置 1。
func (a *AdminHandlers) migratePostsMirror(jobID int64) error {
	s := settings.Load(a.DB, settings.Fallbacks{SiteName: a.Cfg.SiteName, SiteAccent: a.Cfg.SiteAccent})
	rows, err := a.DB.Query("SELECT id, slug, COALESCE(updated_at, created_at), content_cipher FROM posts WHERE tg_synced = 0 ORDER BY id")
	if err != nil {
		return err
	}
	type item struct {
		id      int64
		slug    string
		updated string
		cipher  []byte
	}
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.id, &it.slug, &it.updated, &it.cipher); err != nil {
			rows.Close()
			return err
		}
		items = append(items, it)
	}
	rows.Close()

	for _, it := range items {
		if a.jobStopRequested(jobID) {
			return nil
		}
		size := int64(len(it.cipher))
		if size > tgUploadMax {
			a.jobSkip(jobID, size)
			continue
		}
		fileID, messageID, err := a.tgSendDocument(s.TGBotToken, s.TGChatID, "post-"+it.slug+".enc", it.cipher,
			fmt.Sprintf("blog-post:%s:%s", it.slug, it.updated))
		if err != nil {
			a.jobTick(jobID, false, err.Error(), size)
			continue
		}
		if _, err := a.DB.Exec("UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?",
			fileID, messageID, it.id); err != nil {
			return err
		}
		appendJournal(a.Cfg, map[string]any{
			"kind": "migration", "dir": "posts_mirror", "slug": it.slug,
			"file_id": fileID, "message_id": messageID,
		})
		a.jobTick(jobID, true, "", size)
	}
	a.jobFinish(jobID)
	return nil
}
