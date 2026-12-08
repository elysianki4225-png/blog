// 媒体与正文的 Telegram/磁盘双后端加密存储 + 上传 + TG 镜像（与 Go handlers/media.go 对应）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Busboy from 'busboy';
import { getDb } from './db.js';
import { mediaKey, encrypt, decrypt, sha256hex } from './crypto.js';
import { badReq, internalErr, notFoundErr, goneErr, writeJSON } from './http.js';
import { load as loadSettings } from './settings.js';
import * as tg from './tg.js';

const TG_DOWNLOAD_MAX = 20 * 1024 * 1024;
const TG_UPLOAD_MAX = 50 * 1024 * 1024;

let APP = null;

export function init(app) {
  EXT_OF = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
    'image/webp': 'webp', 'image/avif': 'avif',
    'video/mp4': 'mp4', 'video/webm': 'webm',
  };
  APP = app;
}

let EXT_OF = {};

function extOf(contentType) {
  return EXT_OF[contentType] || null;
}

function mediaLimit(contentType) {
  if (contentType.startsWith('video/')) return { label: '视频', limit: 19 * 1024 * 1024 };
  return { label: '图片', limit: 8 * 1024 * 1024 };
}

function fb() {
  return { siteName: APP.cfg.siteName, siteAccent: APP.cfg.siteAccent };
}

// ---------- 路径 ----------

export function uploadRoot(cfg) {
  return cfg.uploadDir;
}

export function cacheDir(cfg) {
  return path.join(cfg.uploadDir, 'cache');
}

function diskFile(cfg, sha) {
  return path.join(uploadRoot(cfg), `${sha}.bin`);
}

function cacheFile(cfg, sha) {
  return path.join(cacheDir(cfg), `${sha}.bin`);
}

function mkdirs(cfg) {
  try { fs.mkdirSync(uploadRoot(cfg), { recursive: true, mode: 0o755 }); } catch { /* noop */ }
  try { fs.mkdirSync(cacheDir(cfg), { recursive: true, mode: 0o755 }); } catch { /* noop */ }
}

// diskSpace `df -B1 <path>` → {total, free} | null。
export function diskSpace(p) {
  try {
    const out = execFileSync('df', ['-B1', p], { encoding: 'utf8', timeout: 5000 });
    const lines = out.replace(/\n$/, '').split('\n');
    if (lines.length === 0) return null;
    const cols = lines[lines.length - 1].split(/\s+/).filter(Boolean);
    if (cols.length < 4) return null;
    const total = Number.parseInt(cols[1], 10);
    const free = Number.parseInt(cols[3], 10);
    if (!Number.isFinite(total) || !Number.isFinite(free)) return null;
    return { total, free };
  } catch {
    return null;
  }
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// cacheCapBytes 缓存上限：BLOG_CACHE_MAX_MB(16..4096) 或磁盘总量/20（16MB..1GB），失败 256MB。
export function cacheCapBytes(cfg) {
  const v = (process.env.BLOG_CACHE_MAX_MB || '').trim();
  if (v !== '') {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n)) return clamp(n, 16, 4096) * 1024 * 1024;
  }
  const space = diskSpace(uploadRoot(cfg));
  if (space) return clamp(Math.floor(space.total / 20), 16 * 1024 * 1024, 1024 * 1024 * 1024);
  return 256 * 1024 * 1024;
}

function evictCacheToCap(cfg) {
  const capBytes = cacheCapBytes(cfg);
  const dir = cacheDir(cfg);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const files = [];
  let total = 0;
  for (const e of entries) {
    if (!e.isFile()) continue;
    const fp = path.join(dir, e.name);
    try {
      const st = fs.statSync(fp);
      files.push({ path: fp, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    } catch { /* noop */ }
  }
  if (total <= capBytes) return;
  files.sort((a, b) => a.mtime - b.mtime);
  for (const f of files) {
    if (total <= capBytes) break;
    try {
      fs.unlinkSync(f.path);
      total -= f.size;
    } catch { /* noop */ }
  }
}

export function evictCacheToCapPublic(cfg) {
  evictCacheToCap(cfg);
}

// cacheDirBytes 缓存目录一级文件占用。
export function cacheDirBytes(cfg) {
  let bytes = 0;
  try {
    for (const e of fs.readdirSync(cacheDir(cfg), { withFileTypes: true })) {
      if (!e.isFile()) continue;
      try {
        bytes += fs.statSync(path.join(cacheDir(cfg), e.name)).size;
      } catch { /* noop */ }
    }
  } catch { /* noop */ }
  return bytes;
}

function writeCache(cfg, sha, cipher) {
  try {
    fs.mkdirSync(cacheDir(cfg), { recursive: true, mode: 0o755 });
    fs.writeFileSync(cacheFile(cfg, sha), cipher, { mode: 0o644 });
  } catch (e) {
    throw internalErr(e.message);
  }
  evictCacheToCap(cfg);
}

function touchCache(cfg, sha) {
  const fp = cacheFile(cfg, sha);
  try {
    const now = new Date();
    fs.utimesSync(fp, now, now);
  } catch { /* noop */ }
}

// ---------- vault.jsonl ----------

function vaultMaxBytes() {
  const v = (process.env.BLOG_VAULT_MAX_MB || '').trim();
  if (v !== '') {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n)) return clamp(n, 1, 100) * 1024 * 1024;
  }
  return 10 * 1024 * 1024;
}

function appendJournal(cfg, line) {
  let dir = path.dirname(path.normalize(uploadRoot(cfg)));
  if (dir === '' || dir === '.') dir = '.';
  const fp = path.join(dir, 'vault.jsonl');
  try {
    const st = fs.statSync(fp);
    if (st.size > vaultMaxBytes()) {
      try { fs.renameSync(fp, `${fp}.1`); } catch { /* noop */ }
    }
    fs.appendFileSync(fp, JSON.stringify(line) + '\n', { mode: 0o644 });
  } catch { /* 尽力而为 */ }
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

// ---------- 存储 ----------

// storeMediaAsync（TG sendDocument 是网络调用 → 必须 async）。
export async function storeMediaAsync(data, contentType) {
  const ext = extOf(contentType);
  if (!ext) throw badReq('仅支持 PNG / JPEG / GIF / WebP / AVIF 图片与 MP4 / WebM 视频');
  const { label, limit } = mediaLimit(contentType);
  if (data.length > limit) throw badReq(`单个${label}不能超过 ${Math.floor(limit / 1024 / 1024)}MB`);
  const sha = sha256hex(data);

  const db = getDb();
  const exists = db.prepare('SELECT sha256 FROM media WHERE sha256 = ?').get(sha);
  if (exists) {
    return { sha256: sha, url: `/api/media/${sha}.${ext}`, content_type: contentType, size: data.length };
  }

  const key = mediaKey(APP.masterKey);
  const cipher = encrypt(key, data);
  const s = loadSettings(fb());
  mkdirs(APP.cfg);

  let storage, reference;
  if (s.storageMode === 'telegram') {
    if (s.tgBotToken === '' || s.tgChatID === '') throw badReq('Telegram 存储未配置 Bot Token / Chat ID');
    writeCache(APP.cfg, sha, cipher);
    let sent;
    try {
      sent = await tg.tgSendDocument(s.tgBotToken, s.tgChatID, `${sha}.bin`, cipher, `blog-media:${sha}`);
    } catch (e) {
      try { fs.unlinkSync(cacheFile(APP.cfg, sha)); } catch { /* noop */ }
      throw e;
    }
    appendJournal(APP.cfg, {
      kind: 'media', sha256: sha, file_id: sent.fileID, message_id: sent.messageID, ts: unixNow(),
    });
    storage = 'telegram';
    reference = `${sent.fileID}:${sent.messageID}`;
  } else {
    fs.writeFileSync(diskFile(APP.cfg, sha), cipher, { mode: 0o644 });
    storage = 'disk';
    reference = `${sha}.bin`;
  }
  db.prepare('INSERT INTO media (sha256, content_type, size, storage, ref) VALUES (?, ?, ?, ?, ?)')
    .run(sha, contentType, data.length, storage, reference);
  return { sha256: sha, url: `/api/media/${sha}.${ext}`, content_type: contentType, size: data.length };
}

function isHexAny(s) {
  return /^[0-9a-fA-F]+$/.test(s);
}

// fetchMedia 读取并解密一张媒体 → {plain, contentType}。
async function fetchMedia(sha) {
  if (sha.length !== 64 || !isHexAny(sha)) throw notFoundErr();
  const db = getDb();
  const row = db.prepare('SELECT storage, ref, content_type FROM media WHERE sha256 = ?').get(sha);
  if (!row) throw notFoundErr();

  let cipher;
  if (row.storage === 'disk') {
    try {
      cipher = fs.readFileSync(diskFile(APP.cfg, sha));
    } catch {
      throw goneErr();
    }
  } else {
    try {
      cipher = fs.readFileSync(cacheFile(APP.cfg, sha));
      touchCache(APP.cfg, sha);
    } catch {
      const s = loadSettings(fb());
      const fileID = String(row.ref || '').split(':')[0];
      if (s.tgBotToken === '' || fileID === '') throw goneErr();
      cipher = await tg.tgDownload(s.tgBotToken, fileID);
      writeCache(APP.cfg, sha, cipher);
    }
  }

  let plain;
  try {
    plain = decrypt(mediaKey(APP.masterKey), cipher);
  } catch (e) {
    throw internalErr(`decrypt: ${e.message}`);
  }
  return { plain, contentType: row.content_type };
}

// ---------- TG 镜像 ----------

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// spawnPostMirror 异步镜像正文密文到 TG（best-effort，绝不阻塞保存）。
export function spawnPostMirror(app, postID, slug, cipher) {
  (async () => {
    let updated = 'unknown';
    const row = getDb().prepare('SELECT updated_at FROM posts WHERE id = ?').get(postID);
    if (row) updated = row.updated_at;
    await mirrorPostToTelegram(postID, slug, updated, cipher);
  })().catch(e => console.error('镜像任务失败:', e));
}

async function mirrorPostToTelegram(postID, slug, updated, cipher) {
  const s = loadSettings(fb());
  if (s.tgBotToken === '' || s.tgChatID === '') {
    getDb().prepare('UPDATE posts SET tg_synced = 0 WHERE id = ?').run(postID);
    return;
  }
  let lastErr = null;
  for (const delay of [0, 2000, 6000]) {
    if (delay > 0) await sleep(delay);
    try {
      const sent = await tg.tgSendDocument(s.tgBotToken, s.tgChatID, `post-${slug}.enc`, cipher,
        `blog-post:${slug}:${updated}`);
      getDb().prepare('UPDATE posts SET tg_file_id = ?, tg_message_id = ?, tg_synced = 1 WHERE id = ?')
        .run(sent.fileID, sent.messageID, postID);
      appendJournal(APP.cfg, {
        kind: 'post', slug, file_id: sent.fileID, message_id: sent.messageID, updated_at: updated, ts: unixNow(),
      });
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  getDb().prepare('UPDATE posts SET tg_synced = 0 WHERE id = ?').run(postID);
  appendJournal(APP.cfg, {
    kind: 'post', slug, error: lastErr ? lastErr.message : 'telegram mirror failed', updated_at: updated, ts: unixNow(),
  });
}

// spawnDeletePostFromTelegram 删除文章时同步删 TG 密文（best-effort）。
export function spawnDeletePostFromTelegram(app, messageID) {
  if (messageID <= 0) return;
  (async () => {
    const s = loadSettings(fb());
    if (s.tgBotToken === '' || s.tgChatID === '') return;
    try {
      await tg.tgDeleteMessage(s.tgBotToken, s.tgChatID, messageID);
    } catch { /* best-effort */ }
  })().catch(() => {});
}

// ---------- 端点 ----------

// upload POST /api/admin/uploads —— multipart（字段 file）。
export async function upload(ctx) {
  const contentTypeHeader = ctx.req.headers['content-type'] || '';
  if (!contentTypeHeader.startsWith('multipart/form-data')) {
    throw badReq(`multipart 解析失败：request Content-Type isn't multipart/form-data`);
  }
  const fields = await new Promise((resolve, reject) => {
    let fileData = null;
    let fileCT = '';
    let fileSeen = false;
    let tooLarge = false;
    const bb = Busboy({ headers: ctx.req.headers, limits: { fileSize: 20 * 1024 * 1024, files: 4 } });
    const done = (err, result) => {
      bb.removeAllListeners();
      if (err) reject(err);
      else resolve(result);
    };
    bb.on('field', () => { /* 忽略普通字段 */ });
    bb.on('file', (name, stream, info) => {
      if (name !== 'file' || fileSeen) {
        stream.resume(); // 丢弃
        return;
      }
      fileSeen = true;
      fileCT = info.mimeType || '';
      const chunks = [];
      let size = 0;
      stream.on('data', (c) => {
        size += c.length;
        chunks.push(c);
      });
      stream.on('limit', () => {
        tooLarge = true;
      });
      stream.on('end', () => {
        fileData = Buffer.concat(chunks);
      });
    });
    bb.on('error', (e) => done(badReq(`multipart 解析失败：${e.message}`)));
    bb.on('close', () => {
      if (tooLarge) {
        done(badReq('读取上传内容失败：内容超过 20MB'));
        return;
      }
      if (!fileData) {
        done(badReq('缺少文件字段（file）'));
        return;
      }
      done(null, { data: fileData, contentType: fileCT });
    });
    ctx.req.pipe(bb);
  }).catch((e) => {
    if (e instanceof Error && e.status) throw e;
    throw badReq(`multipart 解析失败：${e.message || e}`);
  });

  const stored = await storeMediaAsync(fields.data, fields.contentType);
  writeJSON(ctx.res, 200, {
    ok: true, url: stored.url, sha256: stored.sha256,
    content_type: stored.content_type, size: stored.size,
  });
}

// mediaGet GET /api/media/{name} —— 解密回源。
export async function mediaGet(ctx) {
  const name = ctx.params.name;
  const idx = name.lastIndexOf('.');
  if (idx <= 0) throw notFoundErr();
  const sha = name.slice(0, idx);
  const { plain, contentType } = await fetchMedia(sha);
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'ETag': `"${sha}"`,
  };
  const inm = ctx.req.headers['if-none-match'] || '';
  if (inm !== '' && inm.includes(sha)) {
    ctx.res.writeHead(304, headers);
    ctx.res.end();
    return;
  }
  ctx.res.writeHead(200, headers);
  ctx.res.end(plain);
}
