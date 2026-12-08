// 公开 API（与 Go handlers/blog.go 对应）：健康、文章、标签、分类、归档、点赞、RSS。
import {
  badReq, notFoundErr, tooMany, writeJSON, readJSONBody, clientIP, clamp,
} from '../http.js';
import {
  getDb, tagsOfMany, categoriesOfMany, ftsSearch, getMeta,
} from '../db.js';
import { postKey, decryptStr, sha256hex } from '../crypto.js';
import { render } from '../markdown.js';
import { load as loadSettings } from '../settings.js';

const POST_COLS = 'p.id, p.slug, p.title, p.excerpt, p.published, p.view_count, p.like_count, p.created_at, p.updated_at, p.published_at';
const PER_PAGE_DEFAULT = 9;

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

function fetchPostBySlug(slug, publishedOnly) {
  let sqlText = `SELECT ${POST_COLS} FROM posts p WHERE p.slug = ?`;
  if (publishedOnly) sqlText += ' AND p.published = 1';
  const r = getDb().prepare(sqlText).get(slug);
  return r || null;
}

function summarizeRows(rows) {
  const db = getDb();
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

function settingsFallbacks(app) {
  return { siteName: app.cfg.siteName, siteAccent: app.cfg.siteAccent };
}

// ---------- 元数据 ----------

export function health(ctx) {
  ctx.res.setHeader('X-Blog-Backend', 'node');
  const s = loadSettings(settingsFallbacks(ctx.app));
  writeJSON(ctx.res, 200, {
    status: 'ok',
    service: 'blog-backend',
    backend: 'node',
    version: '0.1.0',
    site_name: s.siteName,
    accent: s.siteAccent,
    socials: s.socials,
    profile: { name: s.profileName, bio: s.profileBio, avatar_url: s.profileAvatar },
  });
}

export function listTags(ctx) {
  const rows = getDb().prepare(`SELECT t.name, COUNT(pt.post_id) AS n
    FROM tags t JOIN post_tags pt ON pt.tag_id = t.id
    JOIN posts p ON p.id = pt.post_id AND p.published = 1
    GROUP BY t.id ORDER BY n DESC, t.name`).all();
  writeJSON(ctx.res, 200, { tags: rows.map(r => ({ name: r.name, count: Number(r.n) })) });
}

export function archive(ctx) {
  const rows = getDb().prepare(`SELECT substr(published_at, 1, 7) AS m, COUNT(*) AS n
    FROM posts WHERE published = 1 AND published_at IS NOT NULL
    GROUP BY m ORDER BY m DESC`).all();
  const months = [];
  for (const r of rows) {
    if (r.m !== null && r.m !== undefined) months.push({ month: r.m, count: Number(r.n) });
  }
  writeJSON(ctx.res, 200, { months });
}

export function listCategories(ctx) {
  const rows = getDb().prepare(`SELECT c.name, c.slug, COUNT(p.id) AS n
    FROM categories c LEFT JOIN posts p ON p.category_id = c.id AND p.published = 1
    GROUP BY c.id ORDER BY n DESC, c.name`).all();
  writeJSON(ctx.res, 200, { categories: rows.map(r => ({ name: r.name, slug: r.slug, count: Number(r.n) })) });
}

export function publicStats(ctx) {
  const db = getDb();
  const posts = Number(db.prepare('SELECT COUNT(*) AS n FROM posts WHERE published = 1').get().n);
  const tags = Number(db.prepare(`SELECT COUNT(DISTINCT t.id) AS n FROM tags t
    JOIN post_tags pt ON pt.tag_id = t.id
    JOIN posts p ON p.id = pt.post_id AND p.published = 1`).get().n);
  const cats = Number(db.prepare('SELECT COUNT(*) AS n FROM categories').get().n);
  writeJSON(ctx.res, 200, { posts, tags, categories: cats });
}

// ---------- 文章列表 ----------

function makeCursor(sort, r) {
  let key;
  if (sort === 'hot') key = String(Number(r.view_count) + Number(r.like_count) * 5);
  else if (r.published_at !== null && r.published_at !== undefined) key = r.published_at;
  else key = r.created_at;
  return Buffer.from(`${key}|${Number(r.id)}`, 'utf8').toString('hex');
}

export function listPosts(ctx) {
  const q = ctx.query;
  let sort = (q.get('sort') || '').trim();
  if (sort === '') sort = 'latest';
  if (!['latest', 'oldest', 'hot'].includes(sort)) throw badReq('sort 只支持 latest|oldest|hot');

  let perPage = PER_PAGE_DEFAULT;
  const pp = q.get('per_page');
  if (pp !== null && pp !== '') {
    const n = Number.parseInt(pp, 10);
    if (Number.isFinite(n)) perPage = n;
  }
  perPage = clamp(perPage, 1, 30);

  const keyExpr = 'COALESCE(p.published_at, p.created_at)';
  const hotExpr = '(p.view_count + p.like_count * 5)';
  let orderSQL = `${keyExpr} DESC, p.id DESC`;
  let keyDirAsc = false;
  if (sort === 'oldest') {
    orderSQL = `${keyExpr} ASC, p.id ASC`;
    keyDirAsc = true;
  } else if (sort === 'hot') {
    orderSQL = `${hotExpr} DESC, p.id DESC`;
  }

  const binds = [];
  const wheres = ['p.published = 1'];

  const sq = (q.get('q') || '').trim();
  if (sq !== '') {
    const ftsIDs = ftsSearch(sq);
    if (ctx.app.cfg.ftsEnabled && ftsIDs.length <= 5000) {
      if (ftsIDs.length === 0) {
        wheres.push('0 = 1');
      } else {
        wheres.push(`p.id IN (${ftsIDs.map(() => '?').join(',')})`);
        for (const id of ftsIDs) binds.push(id);
      }
    } else {
      wheres.push("(p.title LIKE '%' || ? || '%' OR p.excerpt LIKE '%' || ? || '%')");
      binds.push(sq, sq);
    }
  }
  const tag = (q.get('tag') || '').trim();
  if (tag !== '') {
    wheres.push('EXISTS (SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id = p.id AND t.name = ?)');
    binds.push(tag);
  }
  const cat = (q.get('category') || '').trim();
  if (cat !== '') {
    wheres.push('EXISTS (SELECT 1 FROM categories c WHERE c.id = p.category_id AND c.slug = ?)');
    binds.push(cat);
  }
  const month = (q.get('month') || '').trim();
  if (month !== '') {
    if (!/^\d{4}-\d{2}$/.test(month)) throw badReq('month 需要 YYYY-MM 形式');
    wheres.push('substr(p.published_at, 1, 7) = ?');
    binds.push(month);
  }

  const baseWhere = wheres.join(' AND ');
  const baseBindCount = binds.length;

  let cursorMode = false;
  const cur = (q.get('cursor') || '').trim();
  if (cur !== '') {
    let text;
    try {
      text = Buffer.from(cur, 'hex').toString('utf8');
    } catch {
      throw badReq('非法游标');
    }
    if (Buffer.from(cur, 'hex').toString('hex') !== cur.toLowerCase()) throw badReq('非法游标');
    const idx = text.lastIndexOf('|');
    if (idx < 0) throw badReq('非法游标');
    const k = text.slice(0, idx);
    const lastID = Number.parseInt(text.slice(idx + 1), 10);
    if (!Number.isFinite(lastID)) throw badReq('非法游标');
    const cmp = keyDirAsc ? '>' : '<';
    if (sort === 'hot') {
      const score = Number.parseInt(k, 10);
      if (!Number.isFinite(score)) throw badReq('非法游标');
      wheres.push(`(${hotExpr} ${cmp} ? OR (${hotExpr} = ? AND p.id ${cmp} ?))`);
      binds.push(score, score, lastID);
    } else {
      wheres.push(`(${keyExpr} ${cmp} ? OR (${keyExpr} = ? AND p.id ${cmp} ?))`);
      binds.push(k, k, lastID);
    }
    cursorMode = true;
  }
  const whereSQL = wheres.join(' AND ');

  const db = getDb();
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM posts p WHERE ${baseWhere}`).get(...binds.slice(0, baseBindCount)).n);

  let page = 1;
  const pg = q.get('page');
  if (pg !== null && pg !== '') {
    const n = Number.parseInt(pg, 10);
    if (Number.isFinite(n)) page = n;
  }
  page = clamp(page, 1, 10000);

  let listSQL;
  const args = [...binds, perPage + 1];
  if (cursorMode) {
    listSQL = `SELECT ${POST_COLS} FROM posts p WHERE ${whereSQL} ORDER BY ${orderSQL} LIMIT ?`;
  } else {
    const offset = (page - 1) * perPage;
    listSQL = `SELECT ${POST_COLS} FROM posts p WHERE ${whereSQL} ORDER BY ${orderSQL} LIMIT ? OFFSET ${offset}`;
  }
  let list = db.prepare(listSQL).all(...args);
  const hasMore = list.length > perPage;
  if (hasMore) list = list.slice(0, perPage);
  let nextCursor;
  if (hasMore && list.length > 0) nextCursor = makeCursor(sort, list[list.length - 1]);

  const posts = summarizeRows(list);
  const resp = { posts, total, page, per_page: perPage };
  if (nextCursor !== undefined) resp.next_cursor = nextCursor;
  writeJSON(ctx.res, 200, resp);
}

// ---------- 文章详情 / 浏览 / 点赞 ----------

export function getPost(ctx) {
  const row = fetchPostBySlug(ctx.params.slug, true);
  if (!row) throw notFoundErr();
  const id = Number(row.id);
  const tagMap = tagsOfMany([id]);
  const catMap = categoriesOfMany([id]);
  let contentMD = '';
  const cipherRow = getDb().prepare('SELECT content_cipher FROM posts WHERE id = ?').get(id);
  if (cipherRow && cipherRow.content_cipher && cipherRow.content_cipher.length > 0) {
    try {
      contentMD = decryptStr(postKey(ctx.app.masterKey), Buffer.from(cipherRow.content_cipher));
    } catch (err) {
      throw err;
    }
  }
  const contentHTML = render(contentMD);
  const eff = effectsOf(id);
  const summary = rowToSummary(row, tagMap.get(id) || [], catMap.get(id) || null);
  writeJSON(ctx.res, 200, {
    ...summary,
    content_md: contentMD,
    content_html: contentHTML,
    effect_preset: eff.preset,
    effect_css: eff.css,
    effect_js: eff.js,
  });
}

export function viewPost(ctx) {
  const res = getDb().prepare('UPDATE posts SET view_count = view_count + 1 WHERE slug = ? AND published = 1').run(ctx.params.slug);
  if (res.changes === 0) throw notFoundErr();
  writeJSON(ctx.res, 200, { ok: true });
}

function likeSalt() {
  const db = getDb();
  const row = db.prepare("SELECT value FROM meta WHERE key = 'like_salt'").get();
  if (row) return row.value;
  const salt = sha256hex(Buffer.from(String(Date.now()) + Math.random())).slice(0, 32);
  db.prepare("INSERT INTO meta (key, value) VALUES ('like_salt', ?) ON CONFLICT(key) DO NOTHING").run(salt);
  const again = db.prepare("SELECT value FROM meta WHERE key = 'like_salt'").get();
  return again ? again.value : salt;
}

function hashWithSalt(salt, kind, raw) {
  return sha256hex(Buffer.from(`${kind}:${salt}:${raw}`, 'utf8'));
}

function validFingerprint(fp) {
  fp = fp.trim();
  if (fp.length < 16 || fp.length > 128) return false;
  for (let i = 0; i < fp.length; i++) {
    const b = fp.charCodeAt(i);
    if (b < 0x21 || b > 0x7e || fp[i] === '|') return false;
  }
  return true;
}

export function getLike(ctx) {
  const db = getDb();
  const post = db.prepare('SELECT id, like_count FROM posts WHERE slug = ? AND published = 1').get(ctx.params.slug);
  if (!post) throw notFoundErr();
  let liked = false;
  const fp = (ctx.query.get('fp') || '').trim();
  if (fp !== '' && validFingerprint(fp)) {
    const salt = likeSalt();
    const fpHash = hashWithSalt(salt, 'fp', fp);
    const n = db.prepare('SELECT COUNT(*) AS n FROM post_likes WHERE post_id = ? AND fp_hash = ?').get(post.id, fpHash);
    liked = !!(n && n.n > 0);
  }
  writeJSON(ctx.res, 200, { count: Number(post.like_count), liked });
}

export async function toggleLike(ctx) {
  const input = await readJSONBody(ctx.req);
  const fingerprint = String(input.fingerprint || '').trim();
  if (!validFingerprint(fingerprint)) throw badReq('指纹格式非法');
  const db = getDb();
  const post = db.prepare('SELECT id FROM posts WHERE slug = ? AND published = 1').get(ctx.params.slug);
  if (!post) throw notFoundErr();
  const postID = post.id;
  const salt = likeSalt();
  const fpHash = hashWithSalt(salt, 'fp', fingerprint);
  const ipHash = hashWithSalt(salt, 'ip', clientIP(ctx.req));

  // 1) 同 (post, fp) 已存在 → 取消
  const one = db.prepare('SELECT 1 AS x FROM post_likes WHERE post_id = ? AND fp_hash = ? LIMIT 1').get(postID, fpHash);
  if (one) {
    db.prepare('DELETE FROM post_likes WHERE post_id = ? AND fp_hash = ?').run(postID, fpHash);
    db.prepare('UPDATE posts SET like_count = MAX(like_count - 1, 0) WHERE id = ?').run(postID);
    const count = Number(db.prepare('SELECT like_count FROM posts WHERE id = ?').get(postID).like_count);
    writeJSON(ctx.res, 200, { count, liked: false });
    return;
  }
  // 2) 同 post 同 IP 30 天内已有点赞 → 拒绝
  const ipDup = db.prepare("SELECT COUNT(*) AS n FROM post_likes WHERE post_id = ? AND ip_hash = ? AND created_at > datetime('now', '-30 days')").get(postID, ipHash);
  if (ipDup && ipDup.n > 0) throw tooMany();
  // 3) 同 IP 10 分钟内 20 次封顶
  const recent = db.prepare("SELECT COUNT(*) AS n FROM post_likes WHERE ip_hash = ? AND created_at > datetime('now', '-10 minutes')").get(ipHash);
  if (recent && recent.n >= 20) throw tooMany();
  // 并发兜底：INSERT OR IGNORE 命中才 +1
  const res = db.prepare('INSERT OR IGNORE INTO post_likes (post_id, fp_hash, ip_hash) VALUES (?, ?, ?)').run(postID, fpHash, ipHash);
  if (Number(res.changes) === 1) {
    db.prepare('UPDATE posts SET like_count = like_count + 1 WHERE id = ?').run(postID);
  }
  const count = Number(db.prepare('SELECT like_count FROM posts WHERE id = ?').get(postID).like_count);
  writeJSON(ctx.res, 200, { count, liked: true });
}

// ---------- RSS ----------

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function rfc822(dt) {
  const t = new Date(String(dt).replace(' ', 'T') + 'Z');
  if (Number.isNaN(t.getTime())) return dt;
  return t.toUTCString(); // "Mon, 02 Jan 2006 15:04:05 GMT"
}

export function rss(ctx) {
  const db = getDb();
  const rows = db.prepare(`SELECT ${POST_COLS} FROM posts p WHERE p.published = 1 ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.id DESC LIMIT 20`).all();
  const posts = summarizeRows(rows);
  const base = ctx.app.cfg.publicBaseURL;
  const siteName = loadSettings(settingsFallbacks(ctx.app)).siteName;
  let items = '';
  for (const p of posts) {
    const dateSrc = p.published_at || p.created_at;
    const link = `${base}/post.html?slug=${xmlEscape(p.slug)}`;
    items += `<item><title>${xmlEscape(p.title)}</title><link>${link}</link><guid isPermaLink="true">${link}</guid><pubDate>${xmlEscape(rfc822(dateSrc))}</pubDate><description>${xmlEscape(p.excerpt)}</description></item>\n`;
  }
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0"><channel>\n' +
    `<title>${xmlEscape(siteName)}</title>\n` +
    `<link>${xmlEscape(base)}</link>\n` +
    '<description>自托管博客</description>\n' +
    items + '</channel></rss>';
  ctx.res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
  ctx.res.end(body);
}

// ---------- 路由挂载 ----------

export function registerPublicRoutes(router, app) {
  void app; // handlers 通过 ctx.app 取配置
  router.get('/api/health', health);
  router.get('/api/posts', listPosts);
  router.get('/api/posts/{slug}', getPost);
  router.post('/api/posts/{slug}/view', viewPost);
  router.get('/api/tags', listTags);
  router.get('/api/stats', publicStats);
  router.get('/api/posts/{slug}/like', getLike);
  router.post('/api/posts/{slug}/like', toggleLike);
  router.get('/api/categories', listCategories);
  router.get('/api/archive', archive);
  router.get('/rss.xml', rss);
}
