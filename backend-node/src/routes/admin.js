// 管理端 API（与 Go handlers/admin.go 对应）。公开路由与需会话路由在 registerAdminRoutes 统一挂载。
import { randomBytes } from 'node:crypto';
import {
  badReq, conflict, notFoundErr, tooMany, writeJSON, readJSONBody,
  sessionCookie, clearSessionCookie, cookieValue, sessionValid, LoginLimiter, clamp,
} from '../http.js';
import { getDb, getMeta, upsertMeta, tagsOfMany, categoriesOfMany, ftsSearch } from '../db.js';
import { postKey, encryptStr, decryptStr, hashPassword, verifyPassword, sha256hex } from '../crypto.js';
import { render } from '../markdown.js';
import { validatePreset, scopeCSS, validateJS } from '../effects.js';
import { load as loadSettings, view as settingsView, apply as settingsApply } from '../settings.js';
import { createRouter } from '../http.js';
import * as tg from '../tg.js';
import * as xray from '../xray.js';
import * as media from '../media.js';
import * as migrateSvc from '../migrate.js';
import * as domainSvc from '../domain.js';
import * as webauthn from '../webauthn.js';

const POST_COLS = 'p.id, p.slug, p.title, p.excerpt, p.published, p.view_count, p.like_count, p.created_at, p.updated_at, p.published_at';

// ---------- 应用上下文辅助 ----------

function fb(app) {
  return { siteName: app.cfg.siteName, siteAccent: app.cfg.siteAccent };
}

function adminPasswordlessOpen() {
  if (getMeta('admin_passwordless') !== '1') return false;
  return getMeta('admin_password_hash') === null;
}

function sessionToken(req) {
  return cookieValue(req, 'blog_admin') || '';
}

function issueSession(ctx) {
  const token = randomBytes(32).toString('hex');
  const db = getDb();
  db.prepare("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))").run(token);
  db.exec("DELETE FROM sessions WHERE expires_at <= datetime('now')");
  ctx.res.setHeader('Set-Cookie', sessionCookie(token, ctx.app.cfg.cookieSecure));
  return token;
}

function rowToSummary(r, tags, cat) {
  const out = {
    id: Number(r.id),
    slug: r.slug,
    title: r.title,
    excerpt: r.excerpt,
    tags: tags && tags.length ? tags : [],
    published: !!r.published,
    view_count: Number(r.view_count),
    like_count: Number(r.like_count),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
  if (r.published_at !== null && r.published_at !== undefined) out.published_at = r.published_at;
  if (cat && cat.name !== null && cat.name !== undefined) out.category = cat.name;
  if (cat && cat.slug !== null && cat.slug !== undefined) out.category_slug = cat.slug;
  return out;
}

function summarizeRows(rows) {
  const ids = rows.map(r => Number(r.id));
  const tagMap = tagsOfMany(ids);
  const catMap = categoriesOfMany(ids);
  return rows.map(r => rowToSummary(r, tagMap.get(Number(r.id)) || [], catMap.get(Number(r.id)) || null));
}

function effectsOf(postID) {
  const r = getDb().prepare('SELECT effect_preset, effect_css, effect_js FROM posts WHERE id = ?').get(postID);
  if (!r) return { preset: '', css: '', js: '' };
  return { preset: r.effect_preset || '', css: r.effect_css || '', js: r.effect_js || '' };
}

function ftsUpsert(postID, title, excerpt, body) {
  if (!ctxCfg().ftsEnabled) return;
  const db = getDb();
  try {
    db.prepare('DELETE FROM posts_fts WHERE post_id = ?').run(postID);
    db.prepare('INSERT INTO posts_fts (post_id, title, excerpt, body) VALUES (?, ?, ?, ?)').run(postID, title, excerpt, body);
  } catch { /* FTS 不可用时静默 */ }
}

function ftsDelete(postID) {
  if (!ctxCfg().ftsEnabled) return;
  try {
    getDb().prepare('DELETE FROM posts_fts WHERE post_id = ?').run(postID);
  } catch { /* noop */ }
}

let _cfg = null;
function ctxCfg() {
  return _cfg;
}
export function setConfig(cfg) {
  _cfg = cfg;
}

// ---------- 登录 / 会话 ----------

export async function login(ctx) {
  if (ctx.app.limiter.isLimited()) throw tooMany();
  let input = {};
  try {
    input = await readJSONBody(ctx.req);
  } catch {
    input = {};
  }
  const passwordless = adminPasswordlessOpen();
  let ok = false;
  if (passwordless) {
    ok = true;
  } else {
    const hash = getMeta('admin_password_hash');
    if (hash !== null) ok = await verifyPassword(String(input.password || ''), hash);
  }
  if (!ok) {
    ctx.app.limiter.recordFailure();
    writeJSON(ctx.res, 401, { error: '未登录或会话已过期' });
    return;
  }
  ctx.app.limiter.reset();
  issueSession(ctx);
  writeJSON(ctx.res, 200, { ok: true });
}

export function logout(ctx) {
  const token = sessionToken(ctx.req);
  getDb().prepare('DELETE FROM sessions WHERE token = ?').run(token);
  ctx.res.setHeader('Set-Cookie', clearSessionCookie());
  writeJSON(ctx.res, 200, { ok: true });
}

export function me(ctx) {
  const s = loadSettings(fb(ctx.app));
  const passwordless = adminPasswordlessOpen();
  writeJSON(ctx.res, 200, {
    ok: true,
    site_name: s.siteName,
    accent: s.siteAccent,
    storage_mode: s.storageMode,
    setup_completed: s.setupCompleted,
    passwordless,
    admin_password_set: !passwordless,
  });
}

export function firstRun(ctx) {
  writeJSON(ctx.res, 200, { ok: true, passwordless: adminPasswordlessOpen() });
}

const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

function genPassword() {
  const buf = randomBytes(20);
  let out = '';
  for (const b of buf) out += PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length];
  return out;
}

function upsertAdminPassword(hash) {
  upsertMeta('admin_password_hash', hash);
  upsertMeta('admin_passwordless', '0');
}

export async function setupFirst(ctx) {
  if (!adminPasswordlessOpen()) throw badReq('管理员密码已设置；如需修改请到「设置 → 修改密码」');
  const input = await readJSONBody(ctx.req);
  const mode = String(input.mode || '');
  if (mode === 'open') {
    writeJSON(ctx.res, 200, { ok: true, passwordless: true });
    return;
  }
  if (mode === 'generate') {
    const password = genPassword();
    upsertAdminPassword(await hashPassword(password));
    writeJSON(ctx.res, 200, { ok: true, password, passwordless: false });
    return;
  }
  if (mode === 'set') {
    const pw = String(input.password || '').trim();
    if (pw.length < 8) throw badReq('密码至少需要 8 个字符');
    upsertAdminPassword(await hashPassword(pw));
    writeJSON(ctx.res, 200, { ok: true, passwordless: false });
    return;
  }
  throw badReq(`mode 只能是 open | generate | set（收到 ${mode}）`);
}

// ---------- 文章 CRUD ----------

export function adminListPosts(ctx) {
  const q = ctx.query;
  let page = 1;
  const pg = q.get('page');
  if (pg !== null && pg !== '') {
    const n = Number.parseInt(pg, 10);
    if (Number.isFinite(n)) page = n;
  }
  page = clamp(page, 1, 100000);
  let perPage = 20;
  const pp = q.get('per_page');
  if (pp !== null && pp !== '') {
    const n = Number.parseInt(pp, 10);
    if (Number.isFinite(n)) perPage = n;
  }
  perPage = clamp(perPage, 1, 100);
  const offset = (page - 1) * perPage;
  const keyword = (q.get('q') || '').trim();

  const wheres = [];
  const binds = [];
  const status = (q.get('status') || '').trim();
  if (status === 'published') wheres.push('p.published = 1');
  else if (status === 'draft') wheres.push('p.published = 0');
  if (keyword !== '') {
    const ftsIDs = ctx.app.cfg.ftsEnabled ? ftsSearch(keyword) : [];
    if (ctx.app.cfg.ftsEnabled && ftsIDs.length <= 5000) {
      if (ftsIDs.length === 0) {
        wheres.push('0 = 1');
      } else {
        wheres.push(`p.id IN (${ftsIDs.map(() => '?').join(',')})`);
        for (const id of ftsIDs) binds.push(id);
      }
    } else {
      wheres.push("(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%')");
      binds.push(keyword, keyword);
    }
  }
  const whereSQL = wheres.length > 0 ? wheres.join(' AND ') : '1 = 1';

  const db = getDb();
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM posts p WHERE ${whereSQL}`).get(...binds).n);
  const list = db.prepare(`SELECT ${POST_COLS} FROM posts p WHERE ${whereSQL} ORDER BY p.updated_at DESC, p.id DESC LIMIT ? OFFSET ?`)
    .all(...binds, perPage, offset);
  writeJSON(ctx.res, 200, { posts: summarizeRows(list), total, page, per_page: perPage });
}

// normalizeTags trim、去 #、去重、≤32 字、≤10 个。
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (let t of tags) {
    t = String(t).trim();
    if (t.startsWith('#')) t = t.slice(1).trim();
    if (t === '' || [...t].length > 32) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length === 10) break;
  }
  return out;
}

function validateSlug(slug) {
  if (slug === '' || slug.length > 128 || slug.startsWith('-') || slug.endsWith('-') || slug.includes('--')) {
    throw badReq('slug 只能包含小写字母、数字和单个连字符（不以连字符开头/结尾）');
  }
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw badReq('slug 只能包含小写字母、数字和单个连字符（不以连字符开头/结尾）');
  }
}

function resolveSlug(provided, title) {
  if (provided !== undefined && provided !== null) {
    const s = String(provided).trim();
    if (s !== '') {
      validateSlug(s);
      return s;
    }
  }
  let slug = '';
  let lastDash = true;
  for (const ch of title) {
    if (/[a-zA-Z0-9]/.test(ch)) {
      slug += ch.toLowerCase();
      lastDash = false;
    } else if (!lastDash) {
      slug += '-';
      lastDash = true;
    }
  }
  slug = slug.replace(/^-+|-+$/g, '');
  if (slug === '') return `post-${Math.floor(Date.now() / 1000)}`;
  if ([...slug].length > 128) slug = [...slug].slice(0, 128).join('');
  return slug;
}

function syncTags(txStmts, postID, tags) {
  const db = getDb();
  for (const tag of tags) {
    db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(tag);
    const tagID = db.prepare('SELECT id FROM tags WHERE name = ?').get(tag).id;
    db.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)').run(postID, tagID);
  }
}

function isUniqueSlugErr(err) {
  const m = String(err && err.message || err).toLowerCase();
  return m.includes('unique') && m.includes('slug');
}

export async function adminCreatePost(ctx) {
  const input = await readJSONBody(ctx.req);
  const title = String(input.title || '').trim();
  if (title === '') throw badReq('标题不能为空');
  const slug = resolveSlug(input.slug, title);
  const tags = normalizeTags(input.tags);
  const cipher = encryptStr(postKey(ctx.app.masterKey), String(input.content_md || ''));

  let categoryID = null;
  if (input.category !== undefined && input.category !== null) {
    const n = String(input.category).trim();
    if (n !== '') categoryID = resolveCategoryID(n);
  }
  const [preset, perr] = validatePreset(input.effect_preset);
  if (perr) throw badReq(perr);
  const [css, cerr] = scopeCSS(input.effect_css);
  if (cerr) throw badReq(cerr);
  const [js, jerr] = validateJS(input.effect_js);
  if (jerr) throw badReq(jerr);

  const published = input.published ? 1 : 0;
  const db = getDb();
  db.exec('BEGIN');
  let postID;
  try {
    const res = db.prepare(`INSERT INTO posts (slug, title, excerpt, content_cipher, published, published_at, category_id, effect_preset, effect_css, effect_js)
      VALUES (?, ?, ?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END, ?, ?, ?, ?)`)
      .run(slug, title, String(input.excerpt || '').trim(), cipher, published, published, categoryID, preset, css, js);
    postID = Number(res.lastInsertRowid);
    syncTags(null, postID, tags);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (isUniqueSlugErr(err)) throw conflict('slug 已被占用，请换一个');
    throw err;
  }
  ftsUpsert(postID, title, String(input.excerpt || '').trim(), String(input.content_md || ''));
  spawnPostMirror(ctx.app, postID, slug, cipher);
  writeJSON(ctx.res, 201, { ok: true, id: postID, slug });
}

function fetchPostByID(id) {
  return getDb().prepare(`SELECT ${POST_COLS} FROM posts p WHERE p.id = ?`).get(id) || null;
}

function writePostFull(ctx, row) {
  const id = Number(row.id);
  const tagMap = tagsOfMany([id]);
  const catMap = categoriesOfMany([id]);
  let contentMD = '';
  const cipherRow = getDb().prepare('SELECT content_cipher FROM posts WHERE id = ?').get(id);
  if (cipherRow && cipherRow.content_cipher && cipherRow.content_cipher.length > 0) {
    try {
      contentMD = decryptStr(postKey(ctx.app.masterKey), Buffer.from(cipherRow.content_cipher));
    } catch {
      contentMD = '';
    }
  }
  const eff = effectsOf(id);
  const summary = rowToSummary(row, tagMap.get(id) || [], catMap.get(id) || null);
  writeJSON(ctx.res, 200, {
    ...summary,
    content_md: contentMD,
    content_html: render(contentMD),
    effect_preset: eff.preset,
    effect_css: eff.css,
    effect_js: eff.js,
  });
}

function parseID(str) {
  const n = Number.parseInt(str, 10);
  if (!Number.isFinite(n)) throw notFoundErr();
  return n;
}

export function adminGetPost(ctx) {
  const id = parseID(ctx.params.id);
  const row = fetchPostByID(id);
  if (!row) throw notFoundErr();
  writePostFull(ctx, row);
}

export async function adminUpdatePost(ctx) {
  const id = parseID(ctx.params.id);
  const input = await readJSONBody(ctx.req);
  const title = String(input.title || '').trim();
  if (title === '') throw badReq('标题不能为空');
  const db = getDb();
  const old = db.prepare('SELECT slug, published FROM posts WHERE id = ?').get(id);
  if (!old) throw notFoundErr();
  let slug = old.slug;
  if (input.slug !== undefined && input.slug !== null) {
    const s = String(input.slug).trim();
    if (s !== '') {
      validateSlug(s);
      slug = s;
    }
  }
  const tags = normalizeTags(input.tags);
  let categoryID;
  if (input.category !== undefined && input.category !== null) {
    const n = String(input.category).trim();
    categoryID = n === '' ? null : resolveCategoryID(n);
  }
  const [preset, perr] = validatePreset(input.effect_preset);
  if (perr) throw badReq(perr);
  const [css, cerr] = scopeCSS(input.effect_css);
  if (cerr) throw badReq(cerr);
  const [js, jerr] = validateJS(input.effect_js);
  if (jerr) throw badReq(jerr);
  const cipher = encryptStr(postKey(ctx.app.masterKey), String(input.content_md || ''));
  const published = input.published ? 1 : 0;
  const publishNow = input.published && Number(old.published) === 0 ? 1 : 0;

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE posts SET
      slug = ?, title = ?, excerpt = ?, content_cipher = ?,
      published = ?, updated_at = datetime('now'),
      published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END,
      effect_preset = ?, effect_css = ?, effect_js = ?
      WHERE id = ?`)
      .run(slug, title, String(input.excerpt || '').trim(), cipher, published, publishNow, preset, css, js, id);
    if (input.category !== undefined && input.category !== null) {
      db.prepare('UPDATE posts SET category_id = ? WHERE id = ?').run(categoryID, id);
    }
    db.prepare('DELETE FROM post_tags WHERE post_id = ?').run(id);
    syncTags(null, id, tags);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (isUniqueSlugErr(err)) throw conflict('slug 已被占用，请换一个');
    throw err;
  }
  ftsUpsert(id, title, String(input.excerpt || '').trim(), String(input.content_md || ''));
  spawnPostMirror(ctx.app, id, slug, cipher);
  writeJSON(ctx.res, 200, { ok: true, slug });
}

export function adminDeletePost(ctx) {
  const id = parseID(ctx.params.id);
  const db = getDb();
  const tgRow = db.prepare('SELECT tg_message_id FROM posts WHERE id = ?').get(id);
  const res = db.prepare('DELETE FROM posts WHERE id = ?').run(id);
  if (Number(res.changes) === 0) throw notFoundErr();
  ftsDelete(id);
  if (tgRow && tgRow.tg_message_id !== null && tgRow.tg_message_id !== undefined) {
    spawnDeletePostFromTelegram(ctx.app, Number(tgRow.tg_message_id));
  }
  writeJSON(ctx.res, 200, { ok: true });
}

export function togglePublish(ctx) {
  const id = parseID(ctx.params.id);
  const db = getDb();
  const row = db.prepare('SELECT published FROM posts WHERE id = ?').get(id);
  if (!row) throw notFoundErr();
  const newValue = Number(row.published) === 0 ? 1 : 0;
  db.prepare(`UPDATE posts SET published = ?, updated_at = datetime('now'),
    published_at = CASE WHEN ? = 1 AND published_at IS NULL THEN datetime('now') ELSE published_at END
    WHERE id = ?`).run(newValue, newValue, id);
  writeJSON(ctx.res, 200, { ok: true, published: newValue === 1 });
}

export async function adminPreview(ctx) {
  const input = await readJSONBody(ctx.req);
  writeJSON(ctx.res, 200, { html: render(String(input.content_md || '')) });
}

// ---------- 统计 / 密码 ----------

export function adminStats(ctx) {
  const db = getDb();
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM posts').get().n);
  const published = Number(db.prepare('SELECT COUNT(*) AS n FROM posts WHERE published = 1').get().n);
  const totalViews = Number(db.prepare('SELECT COALESCE(SUM(view_count), 0) AS n FROM posts').get().n);
  const tagCount = Number(db.prepare('SELECT COUNT(*) AS n FROM tags').get().n);
  const totalLikes = Number(db.prepare('SELECT COALESCE(SUM(like_count), 0) AS n FROM posts').get().n);
  const recentRows = db.prepare(`SELECT ${POST_COLS} FROM posts p ORDER BY p.updated_at DESC, p.id DESC LIMIT 5`).all();
  writeJSON(ctx.res, 200, {
    total_posts: total,
    published,
    drafts: total - published,
    total_views: totalViews,
    total_likes: totalLikes,
    tag_count: tagCount,
    recent: summarizeRows(recentRows),
  });
}

export async function changePassword(ctx) {
  const input = await readJSONBody(ctx.req);
  const next = String(input.next || '');
  if (next.length < 8) throw badReq('新密码至少 8 个字符');
  const hash = getMeta('admin_password_hash');
  const ok = hash !== null && await verifyPassword(String(input.current || ''), hash);
  if (!ok) throw badReq('当前密码不正确');
  upsertMeta('admin_password_hash', await hashPassword(next));
  getDb().prepare('DELETE FROM sessions WHERE token != ?').run(sessionToken(ctx.req));
  writeJSON(ctx.res, 200, { ok: true });
}

// ---------- 分类 ----------

function resolveCategoryID(name) {
  const db = getDb();
  const exist = db.prepare('SELECT id FROM categories WHERE name = ?').get(name);
  if (exist) return exist.id;
  let slug = slugifyCategory(name);
  let finalSlug = slug;
  for (let i = 2; ; i++) {
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM categories WHERE slug = ?').get(finalSlug);
    if (!cnt || cnt.n === 0) break;
    finalSlug = `${slug}-${i}`;
  }
  const res = db.prepare('INSERT INTO categories (name, slug) VALUES (?, ?)').run(name, finalSlug);
  return Number(res.lastInsertRowid);
}

function slugifyCategory(name) {
  let slug = '';
  let lastDash = false;
  for (const ch of name.toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) {
      slug += ch;
      lastDash = false;
    } else if (!lastDash && slug.length > 0) {
      slug += '-';
      lastDash = true;
    }
  }
  slug = slug.replace(/-+$/, '');
  if (slug === '') {
    // FNV-1a 32（与 Go 一致）
    let h = 0xcbf29ce484222325n;
    const mask = 0xffffffffn;
    for (const b of Buffer.from(name, 'utf8')) {
      h ^= BigInt(b);
      h = (h * 0x100000001b3n) & 0x1ffffffffffffffffn;
    }
    return `cat-${(h & mask).toString(16).padStart(8, '0')}`;
  }
  return slug;
}

export function adminListCategories(ctx) {
  const rows = getDb().prepare(`SELECT c.id, c.name, c.slug, COUNT(p.id) AS n, c.created_at
    FROM categories c LEFT JOIN posts p ON p.category_id = c.id
    GROUP BY c.id ORDER BY n DESC, c.name`).all();
  writeJSON(ctx.res, 200, {
    categories: rows.map(r => ({ id: Number(r.id), name: r.name, slug: r.slug, count: Number(r.n), created_at: r.created_at })),
  });
}

export async function adminCreateCategory(ctx) {
  const input = await readJSONBody(ctx.req);
  const name = String(input.name || '').trim();
  if (name === '' || [...name].length > 64) throw badReq('分类名不能为空且不超过 64 字符');
  const id = resolveCategoryID(name);
  writeJSON(ctx.res, 200, { ok: true, id });
}

export async function adminRenameCategory(ctx) {
  const id = parseID(ctx.params.id);
  const input = await readJSONBody(ctx.req);
  const name = String(input.name || '').trim();
  if (name === '' || [...name].length > 64) throw badReq('分类名不能为空且不超过 64 字符');
  let res;
  try {
    res = getDb().prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, id);
  } catch (err) {
    if (String(err.message).toLowerCase().includes('unique')) throw conflict('同名分类已存在');
    throw err;
  }
  if (Number(res.changes) === 0) throw notFoundErr();
  writeJSON(ctx.res, 200, { ok: true });
}

export function adminDeleteCategory(ctx) {
  const id = parseID(ctx.params.id);
  const res = getDb().prepare('DELETE FROM categories WHERE id = ?').run(id);
  if (Number(res.changes) === 0) throw notFoundErr();
  writeJSON(ctx.res, 200, { ok: true });
}

// ---------- 设置 ----------

export function adminSettingsGet(ctx) {
  writeJSON(ctx.res, 200, settingsView(loadSettings(fb(ctx.app))));
}

export async function adminSettingsPut(ctx) {
  const input = await readJSONBody(ctx.req);
  try {
    const s = settingsApply(fb(ctx.app), input);
    writeJSON(ctx.res, 200, settingsView(s));
  } catch (err) {
    if (err instanceof Error && !(err.status >= 400 && err.status < 600)) throw badReq(err.message);
    throw err;
  }
}

// ---------- TG 探测 ----------

export async function testTelegram(ctx) {
  const input = await readJSONBody(ctx.req);
  const s = loadSettings(fb(ctx.app));
  let token = s.tgBotToken;
  if (input.tgBotToken !== undefined && input.tgBotToken !== null) {
    const t = String(input.tgBotToken).trim();
    if (t !== '') token = t;
  }
  let chatID = s.tgChatID;
  if (input.tgChatId !== undefined && input.tgChatId !== null) {
    const c = String(input.tgChatId).trim();
    if (c !== '') chatID = c;
  }
  if (token === '' || chatID === '') throw badReq('请填写 Bot Token 和 Chat ID');
  const { bot, chat } = await tg.tgProbe(ctx.app, token, chatID);
  writeJSON(ctx.res, 200, { ok: true, bot, chat });
}

// ---------- TG 代理 / Xray / 存储 / 域名 / 上传 / 安全密钥 ----------

export function tgProxyGet(ctx) {
  const xrayBin = '/usr/local/bin/xray';
  const helper = xray.xrayHelperPath();
  writeJSON(ctx.res, 200, {
    network: ctx.app.cfg.tgNetwork,
    direct_env: ctx.app.cfg.tgDirect,
    proxy: tg.loadProxy(),
    xray: {
      installed: tg.fileExists(xrayBin),
      helper,
      helper_present: tg.fileExists(helper),
    },
  });
}

export function storageStats(ctx) {
  const db = getDb();
  const m = db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN storage = 'disk' THEN 1 ELSE 0 END), 0) AS disk_media,
    COALESCE(SUM(CASE WHEN storage = 'telegram' THEN 1 ELSE 0 END), 0) AS tg_media,
    COALESCE(SUM(size), 0) AS media_bytes
    FROM media`).get();
  const posts = Number(db.prepare('SELECT COUNT(*) AS n FROM posts').get().n);
  const postsSynced = Number(db.prepare('SELECT COUNT(*) AS n FROM posts WHERE tg_synced = 1').get().n);
  const s = loadSettings(fb(ctx.app));
  const cacheBytes = media.cacheDirBytes(ctx.app.cfg);
  const space = media.diskSpace(ctx.app.cfg.uploadDir);
  const resp = {
    storage_mode: s.storageMode,
    tg_configured: s.tgBotToken !== '' && s.tgChatID !== '',
    disk_media: Number(m.disk_media),
    tg_media: Number(m.tg_media),
    media_bytes: Number(m.media_bytes),
    posts,
    posts_synced: postsSynced,
    cache_bytes: cacheBytes,
    cache_cap_bytes: media.cacheCapBytes(ctx.app.cfg),
    disk_total_bytes: space ? space.total : null,
    disk_free_bytes: space ? space.free : null,
  };
  writeJSON(ctx.res, 200, resp);
}

export function storageJobs(ctx) {
  const rows = getDb().prepare(`SELECT id, kind, direction, status, total, done, failed, skipped, bytes_done, bytes_total, last_error, created_at, updated_at
    FROM migration_jobs ORDER BY id DESC LIMIT 10`).all();
  const jobs = rows.map(r => ({
    id: Number(r.id),
    kind: r.kind,
    direction: r.direction,
    status: r.status,
    total: Number(r.total),
    done: Number(r.done),
    failed: Number(r.failed),
    skipped: Number(r.skipped),
    bytes_done: Number(r.bytes_done),
    bytes_total: Number(r.bytes_total),
    last_error: r.last_error === null || r.last_error === undefined ? null : r.last_error,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
  writeJSON(ctx.res, 200, { jobs });
}

export function storageCancelJob(ctx) {
  const id = Number.parseInt(ctx.params.id, 10);
  if (!Number.isFinite(id)) throw badReq('任务不在运行中（或已结束）');
  const res = getDb().prepare("UPDATE migration_jobs SET status = 'cancelled', updated_at = datetime('now') WHERE id = ? AND status = 'running'").run(id);
  if (Number(res.changes) === 0) throw badReq('任务不在运行中（或已结束）');
  writeJSON(ctx.res, 200, { ok: true });
}

export function passkeysList(ctx) {
  const rows = getDb().prepare('SELECT credential_id, label, created_at FROM webauthn_credentials ORDER BY created_at, credential_id').all();
  const keys = rows.map(r => ({ id: r.credential_id, label: r.label, created_at: r.created_at }));
  writeJSON(ctx.res, 200, { ok: true, keys, count: keys.length });
}

export function passkeyDelete(ctx) {
  const id = String(ctx.params.credential_id || '').trim();
  let decoded;
  try {
    decoded = Buffer.from(id, 'base64url');
  } catch {
    decoded = Buffer.alloc(0);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(id) || decoded.length < 8) throw badReq('安全密钥 id 不正确');
  const res = getDb().prepare('DELETE FROM webauthn_credentials WHERE credential_id = ?').run(id);
  if (Number(res.changes) === 0) throw badReq('没有找到这枚安全密钥（可能已被删除）');
  writeJSON(ctx.res, 200, { ok: true });
}

// ---------- 镜像钩子（异步派发，实现见 media.js） ----------

function spawnPostMirror(app, postID, slug, cipher) {
  media.spawnPostMirror(app, postID, slug, cipher);
}

function spawnDeletePostFromTelegram(app, messageID) {
  media.spawnDeletePostFromTelegram(app, messageID);
}

// ---------- 路由挂载 ----------

export function registerAdminRoutes(router, app) {
  setConfig(app.cfg);
  tg.init(app);
  xray.init(app);
  media.init(app);
  migrateSvc.init(app);
  domainSvc.init(app);
  webauthn.init(app);

  const auth = (handler) => handler; // 统一在 dispatch 层做会话校验（见 server.js）

  // 公开
  router.post('/api/admin/login', login);
  router.get('/api/admin/first-run', firstRun);
  router.post('/api/admin/setup-first', setupFirst);
  router.post('/api/admin/passkeys/login/start', webauthn.passkeyLoginStart);
  router.post('/api/admin/passkeys/login/finish', webauthn.passkeyLoginFinish);

  // 需会话（opts.admin = true）
  const A = (h) => ({ handler: h, admin: true });
  router.get('/api/admin/me', A(me));
  router.post('/api/admin/logout', A(logout));
  router.get('/api/admin/posts', A(adminListPosts));
  router.post('/api/admin/posts', A(adminCreatePost));
  router.get('/api/admin/posts/{id}', A(adminGetPost));
  router.put('/api/admin/posts/{id}', A(adminUpdatePost));
  router.delete('/api/admin/posts/{id}', A(adminDeletePost));
  router.post('/api/admin/posts/{id}/toggle-publish', A(togglePublish));
  router.post('/api/admin/preview', A(adminPreview));
  router.get('/api/admin/stats', A(adminStats));
  router.post('/api/admin/password', A(changePassword));
  router.get('/api/admin/categories', A(adminListCategories));
  router.post('/api/admin/categories', A(adminCreateCategory));
  router.put('/api/admin/categories/{id}', A(adminRenameCategory));
  router.delete('/api/admin/categories/{id}', A(adminDeleteCategory));
  router.get('/api/admin/settings', A(adminSettingsGet));
  router.put('/api/admin/settings', A(adminSettingsPut));
  router.post('/api/admin/settings/test-telegram', A(testTelegram));
  router.get('/api/admin/tg-proxy', A(tgProxyGet));
  router.put('/api/admin/tg-proxy', A(tg.tgProxyPut));
  router.delete('/api/admin/tg-proxy', A(tg.tgProxyDelete));
  router.post('/api/admin/tg-proxy/probe', A(tg.tgProxyProbe));
  router.post('/api/admin/xray/install', A(xray.xrayInstall));
  router.post('/api/admin/xray/uninstall', A(xray.xrayUninstall));
  router.get('/api/admin/storage/stats', A(storageStats));
  router.get('/api/admin/storage/jobs', A(storageJobs));
  router.post('/api/admin/storage/preflight', A(migrateSvc.storagePreflight));
  router.post('/api/admin/storage/migrate', A(migrateSvc.storageMigrate));
  router.post('/api/admin/storage/jobs/{id}/cancel', A(storageCancelJob));
  router.post('/api/admin/uploads', A(media.upload));
  router.get('/api/admin/domain', A(domainSvc.domainGet));
  router.put('/api/admin/domain', A(domainSvc.domainPut));
  router.post('/api/admin/domain/preview', A(domainSvc.domainPreview));
  router.post('/api/admin/domain/apply', A(domainSvc.domainApply));
  router.get('/api/admin/passkeys', A(passkeysList));
  router.post('/api/admin/passkeys/register/start', A(webauthn.passkeyRegisterStart));
  router.post('/api/admin/passkeys/register/finish', A(webauthn.passkeyRegisterFinish));
  router.delete('/api/admin/passkeys/{credential_id}', A(passkeyDelete));

  // 媒体回源（公开）
  router.get('/api/media/{name}', media.mediaGet);
}
