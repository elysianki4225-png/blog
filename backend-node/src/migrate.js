// 管理端「数据迁移」：磁盘 ↔ Telegram 双向迁移（媒体）+ 文章密文镜像补齐（与 Go handlers/migrate.go 对应）。
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './db.js';
import { mediaKey, decrypt, sha256hex } from './crypto.js';
import { badReq, conflict, writeJSON, readJSONBody } from './http.js';
import { load as loadSettings } from './settings.js';
import * as tg from './tg.js';
import { diskSpace, uploadRoot, cacheDirBytes, evictCacheToCapPublic } from './media.js';

const DISK_RESERVE_BYTES = 512 * 1024 * 1024;
const TG_DOWNLOAD_MAX = 20 * 1024 * 1024;
const TG_UPLOAD_MAX = 50 * 1024 * 1024;

let APP = null;

export function init(app) {
  APP = app;
}

function fb() {
  return { siteName: APP.cfg.siteName, siteAccent: APP.cfg.siteAccent };
}

function validKind(kind) {
  return ['media_to_tg', 'media_to_disk', 'posts_mirror'].includes(kind);
}

function exclusionNotes(kind) {
  if (kind === 'media_to_tg') {
    return [
      '单文件 > 20MB（TG Bot API getFile 回源上限，迁过去也读不出来）——保留在磁盘并跳过',
      'vault.jsonl 操作日志、磁盘上的 SQLite 数据库、posts_fts 全文索引、secret.key 主密钥 —— 本就不迁移',
      '文章正文密文（content_cipher）不在本任务搬运；TG 里的文章镜像只是副本',
      'likes / 分类 / 标签 / sessions —— 结构性数据不纳入迁移',
      '迁移期间产生的缓存会在迁移后清理并受 LRU 上限约束',
    ];
  }
  if (kind === 'media_to_disk') {
    return [
      '单文件 > 20MB（TG Bot API getFile 上限，无法回源）——跳过，只能留在 TG 或手动删',
      'TG 里的文章密文镜像消息不会回搬；本任务只搬媒体文件',
      '没有 TG 凭据时只能迁移本地缓存命中的项，其余会失败',
      'vault.jsonl 日志、数据库、secret.key —— 本就不迁移',
    ];
  }
  return [
    '本任务只向上补齐文章密文副本，不会搬走本地 content_cipher（本地始终是主库）',
    '单篇正文 > 50MB（TG Bot API sendDocument 上限）——跳过',
    'TG 中孤儿镜像消息（本地文章已删但 TG 还在）不会被本任务清理',
    '媒体文件不在本任务范围，见上面两个媒体迁移',
  ];
}

// fmtBytes 人类可读字节数（与 Rust fmt_bytes 一致）。
export function fmtBytes(n) {
  const kb = 1024;
  const mb = 1024 * kb;
  const gb = 1024 * mb;
  if (n >= gb) return `${(n / gb).toFixed(2)} GB`;
  if (n >= mb) return `${(n / mb).toFixed(1)} MB`;
  if (n >= kb) return `${(n / kb).toFixed(1)} KB`;
  return `${n} B`;
}

function gatherCandidates(kind) {
  const db = getDb();
  const out = [];
  if (kind === 'media_to_tg' || kind === 'media_to_disk') {
    const storage = kind === 'media_to_disk' ? 'telegram' : 'disk';
    const rows = db.prepare('SELECT sha256, size FROM media WHERE storage = ? ORDER BY id').all(storage);
    for (const r of rows) {
      const sha = r.sha256;
      let label = sha;
      if (label.length > 8) label = label.slice(0, 8);
      label += '…';
      out.push({
        id: sha, label, bytes: Number(r.size),
        migratable: Number(r.size) <= TG_DOWNLOAD_MAX,
        skipReason: '超过 TG Bot API 回源上限（20MB），迁移后无法读取',
      });
    }
    return out;
  }
  if (kind === 'posts_mirror') {
    const rows = db.prepare('SELECT id, slug, COALESCE(LENGTH(content_cipher), 0) AS size FROM posts WHERE tg_synced = 0 ORDER BY id').all();
    for (const r of rows) {
      let short = r.slug;
      if ([...short].length > 32) short = [...short].slice(0, 32).join('');
      out.push({
        id: String(r.id), label: `#${r.id} ${short}`, bytes: Number(r.size),
        migratable: Number(r.size) <= TG_UPLOAD_MAX,
        skipReason: '单篇正文超过 TG Bot API sendDocument 上限（50MB）',
      });
    }
    return out;
  }
  throw badReq('未知迁移类型');
}

function computePreflight(kind) {
  const s = loadSettings(fb());
  const candidates = gatherCandidates(kind);
  const tgConfigured = s.tgBotToken !== '' && s.tgChatID !== '';

  let totalItems = 0, totalBytes = 0, eligibleItems = 0, eligibleBytes = 0;
  for (const c of candidates) {
    totalItems++;
    totalBytes += c.bytes;
    if (c.migratable) {
      eligibleItems++;
      eligibleBytes += c.bytes;
    }
  }
  const skippedItems = totalItems - eligibleItems;
  const skippedBytes = totalBytes - eligibleBytes;

  const messages = [];
  let ok = true;

  if (kind !== 'media_to_disk' && !tgConfigured) {
    ok = false;
    messages.push('Telegram 未配置 Bot Token / Chat ID：请先在「图片与正文存储」里配置');
  }
  if (kind === 'media_to_disk' && !tgConfigured) {
    messages.push('Telegram 未配置：只能迁移本地缓存已命中的项，其余将失败；建议先配置 TG');
  }

  let diskNeeded = null;
  if (kind === 'media_to_disk') {
    diskNeeded = eligibleBytes + Math.floor(eligibleBytes / 100);
  }
  const space = diskSpace(uploadRoot(APP.cfg));
  const totalOut = space ? space.total : null;
  const freeOut = space ? space.free : null;
  let diskOK = true;
  if (diskNeeded !== null) {
    if (freeOut !== null) {
      diskOK = freeOut >= diskNeeded + DISK_RESERVE_BYTES;
      if (!diskOK) {
        ok = false;
        messages.push(
          `磁盘空间不足：需回搬约 ${fmtBytes(diskNeeded + DISK_RESERVE_BYTES)}（待迁媒体 ${fmtBytes(diskNeeded)}）｜探测到剩余 ${fmtBytes(freeOut)} / 共 ${fmtBytes(totalOut)}；至少需要再留 512MB 余量。请先媒体→TG 释放磁盘，或清理后再试`,
        );
      } else {
        messages.push(
          `磁盘空间充足：需回搬约 ${fmtBytes(diskNeeded)}｜探测到剩余 ${fmtBytes(freeOut)} / 共 ${fmtBytes(totalOut)}（另保留 512MB 余量）`,
        );
      }
    } else {
      diskOK = false;
      ok = false;
      messages.push('无法自动检测磁盘可用空间（df 不可用），为安全起见不允许开始迁移；请修复检测环境后重试');
    }
  } else if (freeOut !== null && freeOut < 1024 * 1024 * 1024) {
    messages.push(
      `提示：探测到磁盘剩余 ${fmtBytes(freeOut)} / 共 ${fmtBytes(totalOut)}，偏紧，建议关注（本方向迁移本身不额外占盘，缓存有 LRU 上限）`,
    );
  }

  if (skippedItems > 0) {
    messages.push(`将跳过 ${skippedItems} 项（合计 ${fmtBytes(skippedBytes)}），原因见下方列表`);
  }
  if (kind === 'media_to_tg') {
    messages.push('迁移成功后会立即清理对应本地缓存，磁盘占用只会减少');
  }

  const skipped = [];
  for (const c of candidates) {
    if (c.migratable) continue;
    if (skipped.length >= 20) break;
    skipped.push({ id: c.label, size: c.bytes, reason: c.skipReason });
  }

  return {
    total_items: totalItems,
    eligible_items: eligibleItems,
    skipped_items: skippedItems,
    total_bytes: totalBytes,
    eligible_bytes: eligibleBytes,
    skipped_bytes: skippedBytes,
    disk_total_bytes: totalOut,
    disk_free_bytes: freeOut,
    disk_needed_bytes: diskNeeded,
    disk_reserve_bytes: DISK_RESERVE_BYTES,
    disk_ok: diskOK,
    tg_configured: tgConfigured,
    ok_to_proceed: ok,
    messages,
    skipped,
    excludes: exclusionNotes(kind),
  };
}

function runningJobs() {
  return Number(getDb().prepare("SELECT COUNT(*) AS n FROM migration_jobs WHERE status = 'running'").get().n);
}

export async function storagePreflight(ctx) {
  const input = await readJSONBody(ctx.req);
  const kind = String(input.kind || '').trim();
  if (!validKind(kind)) throw badReq('未知迁移类型');
  if (runningJobs() > 0) throw conflict('已有迁移任务在运行，请等待其完成或先取消');
  writeJSON(ctx.res, 200, computePreflight(kind));
}

export async function storageMigrate(ctx) {
  const input = await readJSONBody(ctx.req);
  const kind = String(input.kind || '').trim();
  if (!validKind(kind)) throw badReq('未知迁移类型');
  const direction = kind === 'media_to_disk' ? 'to_disk' : 'to_telegram';

  const s = loadSettings(fb());
  if (kind !== 'media_to_disk' && (s.tgBotToken === '' || s.tgChatID === '')) {
    throw badReq('Telegram 未配置 Bot Token / Chat ID，无法迁移到 TG');
  }

  const pf = computePreflight(kind);
  if (!pf.ok_to_proceed) throw badReq(`预检未通过：${pf.messages.join('；')}`);
  if (runningJobs() > 0) throw conflict('已有迁移任务在运行，请等待其完成或先取消');

  const db = getDb();
  const res = db.prepare('INSERT INTO migration_jobs (kind, direction, total, bytes_total) VALUES (?, ?, ?, ?)')
    .run(kind, direction, pf.total_items, pf.total_bytes);
  const jobID = Number(res.lastInsertRowid);

  runMigrationJob(jobID, kind).catch(e => console.error('迁移任务异常:', e));

  writeJSON(ctx.res, 200, {
    ok: true,
    job_id: jobID,
    total: pf.total_items,
    eligible_items: pf.eligible_items,
    skipped_items: pf.skipped_items,
    total_bytes: pf.total_bytes,
  });
}

async function runMigrationJob(jobID, kind) {
  let runErr = null;
  try {
    if (kind === 'media_to_tg') await migrateMediaToTG(jobID);
    else if (kind === 'media_to_disk') await migrateMediaToDisk(jobID);
    else await migratePostsMirror(jobID);
  } catch (e) {
    runErr = e;
  }
  if (runErr) {
    const msg = runErr && runErr.message ? runErr.message : String(runErr);
    getDb().prepare("UPDATE migration_jobs SET status = 'failed', last_error = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'")
      .run(msg, jobID);
    appendJournalLocal({ kind: 'migration', job: jobID, error: msg });
  }
}

function appendJournalLocal(line) {
  // media.js 的 appendJournal 不导出 → 这里内联同等逻辑
  let dir = path.dirname(path.normalize(APP.cfg.uploadDir));
  if (dir === '' || dir === '.') dir = '.';
  const fp = path.join(dir, 'vault.jsonl');
  try {
    fs.appendFileSync(fp, JSON.stringify(line) + '\n', { mode: 0o644 });
  } catch { /* best-effort */ }
}

function jobStopRequested(jobID) {
  const row = getDb().prepare('SELECT status FROM migration_jobs WHERE id = ?').get(jobID);
  if (!row) return true;
  return row.status !== 'running';
}

function jobTick(jobID, ok, errMsg, bytes) {
  const db = getDb();
  if (ok) {
    db.prepare("UPDATE migration_jobs SET done = done + 1, bytes_done = bytes_done + ?, updated_at = datetime('now') WHERE id = ?")
      .run(bytes, jobID);
  } else {
    db.prepare("UPDATE migration_jobs SET failed = failed + 1, bytes_done = bytes_done + ?, last_error = ?, updated_at = datetime('now') WHERE id = ?")
      .run(bytes, errMsg || '未知错误', jobID);
  }
}

function jobSkip(jobID, bytes) {
  getDb().prepare("UPDATE migration_jobs SET skipped = skipped + 1, bytes_done = bytes_done + ?, updated_at = datetime('now') WHERE id = ?")
    .run(bytes, jobID);
}

function jobFinish(jobID) {
  const db = getDb();
  const row = db.prepare('SELECT failed FROM migration_jobs WHERE id = ?').get(jobID);
  const status = row && Number(row.failed) > 0 ? 'failed' : 'done';
  db.prepare("UPDATE migration_jobs SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'")
    .run(status, jobID);
}

function diskFile(sha) {
  return path.join(APP.cfg.uploadDir, `${sha}.bin`);
}

function cacheFile(sha) {
  return path.join(APP.cfg.uploadDir, 'cache', `${sha}.bin`);
}

function writeCache(sha, cipher) {
  const dir = path.join(APP.cfg.uploadDir, 'cache');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(cacheFile(sha), cipher, { mode: 0o644 });
  } catch (e) {
    throw new Error(`写缓存失败：${e.message}`);
  }
  evictCacheToCapPublic(APP.cfg);
}

function unlinkQuiet(p) {
  try { fs.unlinkSync(p); } catch { /* noop */ }
}

async function migrateMediaToTG(jobID) {
  const s = loadSettings(fb());
  const rows = getDb().prepare("SELECT sha256, size FROM media WHERE storage = 'disk' ORDER BY id").all();
  const items = rows.map(r => ({ sha: r.sha256, size: Number(r.size) }));

  for (const it of items) {
    if (jobStopRequested(jobID)) return;
    if (it.size > TG_DOWNLOAD_MAX) {
      jobSkip(jobID, it.size);
      continue;
    }
    let cipher;
    try {
      cipher = fs.readFileSync(diskFile(it.sha));
    } catch {
      jobTick(jobID, false, `磁盘文件缺失：${it.sha}`, it.size);
      continue;
    }
    try {
      writeCache(it.sha, cipher);
    } catch (e) {
      jobTick(jobID, false, `写缓存失败：${e.message}`, it.size);
      continue;
    }
    let sent;
    try {
      sent = await tg.tgSendDocument(s.tgBotToken, s.tgChatID, `${it.sha}.bin`, cipher, `blog-media:${it.sha}`);
    } catch (e) {
      unlinkQuiet(cacheFile(it.sha));
      jobTick(jobID, false, e.message || String(e), it.size);
      continue;
    }
    try {
      await tgProbeFile(s.tgBotToken, sent.fileID);
    } catch {
      unlinkQuiet(cacheFile(it.sha));
      jobTick(jobID, false, 'getFile 校验失败', it.size);
      continue;
    }
    getDb().prepare("UPDATE media SET storage = 'telegram', ref = ? WHERE sha256 = ? AND storage = 'disk'")
      .run(`${sent.fileID}:${sent.messageID}`, it.sha);
    unlinkQuiet(diskFile(it.sha));
    unlinkQuiet(cacheFile(it.sha));
    appendJournalLocal({
      kind: 'migration', dir: 'media_to_tg', sha256: it.sha,
      file_id: sent.fileID, message_id: sent.messageID,
    });
    jobTick(jobID, true, '', it.size);
  }
  evictCacheToCapPublic(APP.cfg);
  jobFinish(jobID);
}

async function tgProbeFile(token, fileID) {
  // getFile 只读校验（走 tg 模块内部 → 用公开的 tgDownload 太重；这里用 probe 方式直接调 API）
  const { tgCallAsPublic } = await import('./tg.js');
  await tgCallAsPublic(token, 'getFile', { file_id: fileID });
}

async function migrateMediaToDisk(jobID) {
  const s = loadSettings(fb());
  const key = mediaKey(APP.masterKey);
  const rows = getDb().prepare("SELECT sha256, ref, size FROM media WHERE storage = 'telegram' ORDER BY id").all();
  const items = rows.map(r => ({ sha: r.sha256, ref: r.ref, size: Number(r.size) }));

  let remaining = 0;
  for (const it of items) {
    if (it.size <= TG_DOWNLOAD_MAX) remaining += it.size;
  }
  const space = diskSpace(uploadRoot(APP.cfg));
  if (space && space.free < remaining + DISK_RESERVE_BYTES) {
    throw badReq(`磁盘空间不足：需 ${fmtBytes(remaining + DISK_RESERVE_BYTES)}，可用 ${fmtBytes(space.free)}（含 512MB 余量不足）。请先清理或分批迁移`);
  }

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (jobStopRequested(jobID)) return;
    if (idx > 0 && idx % 25 === 0) {
      const sp = diskSpace(uploadRoot(APP.cfg));
      if (sp && sp.free < DISK_RESERVE_BYTES) {
        throw badReq(`迁移中止：磁盘只剩 ${fmtBytes(sp.free)}，不足以安全继续（已完成的文件不会丢失，清理空间后可重新发起）`);
      }
    }
    if (it.size > TG_DOWNLOAD_MAX) {
      jobSkip(jobID, it.size);
      continue;
    }
    let cipher = null;
    let got = false;
    try {
      cipher = fs.readFileSync(cacheFile(it.sha));
      got = true;
    } catch {
      const fileID = String(it.ref || '').split(':')[0];
      if (fileID !== '' && s.tgBotToken !== '') {
        try {
          cipher = await tg.tgDownload(s.tgBotToken, fileID);
          got = true;
        } catch (e) {
          jobTick(jobID, false, e.message || String(e), it.size);
        }
      }
    }
    if (!got) continue;

    let plain = null;
    let decOk = false;
    try {
      plain = decrypt(key, cipher);
      decOk = sha256hex(plain) === it.sha;
    } catch {
      decOk = false;
    }
    if (!decOk) {
      jobTick(jobID, false, `校验失败（sha256/解密不匹配）：${it.sha}`, it.size);
      continue;
    }
    const tmp = diskFile(`${it.sha}.tmp-${process.pid}`);
    try {
      fs.writeFileSync(tmp, cipher, { mode: 0o644 });
      fs.renameSync(tmp, diskFile(it.sha));
    } catch (e) {
      unlinkQuiet(tmp);
      jobTick(jobID, false, `写磁盘失败：${e.message}`, it.size);
      continue;
    }
    getDb().prepare("UPDATE media SET storage = 'disk', ref = ? WHERE sha256 = ? AND storage = 'telegram'")
      .run(`${it.sha}.bin`, it.sha);
    unlinkQuiet(cacheFile(it.sha));
    const parts = String(it.ref || '').split(':');
    if (parts.length === 2 && parts[1] !== '') {
      const msgID = Number.parseInt(parts[1], 10);
      if (Number.isFinite(msgID) && msgID > 0 && s.tgBotToken !== '') {
        try {
          await tg.tgDeleteMessage(s.tgBotToken, s.tgChatID, msgID);
        } catch { /* best-effort */ }
      }
    }
    appendJournalLocal({ kind: 'migration', dir: 'media_to_disk', sha256: it.sha });
    jobTick(jobID, true, '', it.size);
  }
  jobFinish(jobID);
}

async function migratePostsMirror(jobID) {
  const s = loadSettings(fb());
  const rows = getDb().prepare('SELECT id, slug, COALESCE(updated_at, created_at) AS updated, content_cipher FROM posts WHERE tg_synced = 0 ORDER BY id').all();
  const items = rows.map(r => ({
    id: Number(r.id), slug: r.slug, updated: r.updated,
    cipher: r.content_cipher ? Buffer.from(r.content_cipher) : Buffer.alloc(0),
  }));

  for (const it of items) {
    if (jobStopRequested(jobID)) return;
    const size = it.cipher.length;
    if (size > TG_UPLOAD_MAX) {
      jobSkip(jobID, size);
      continue;
    }
    let sent;
    try {
      sent = await tg.tgSendDocument(s.tgBotToken, s.tgChatID, `post-${it.slug}.enc`, it.cipher,
        `blog-post:${it.slug}:${it.updated}`);
    } catch (e) {
      jobTick(jobID, false, e.message || String(e), size);
      continue;
    }
    getDb().prepare('UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?')
      .run(sent.fileID, sent.messageID, it.id);
    appendJournalLocal({
      kind: 'migration', dir: 'posts_mirror', slug: it.slug,
      file_id: sent.fileID, message_id: sent.messageID,
    });
    jobTick(jobID, true, '', size);
  }
  jobFinish(jobID);
}
