// HTTP 基础设施：错误模型、JSON 读写、路由、会话 Cookie、限流（与 Go handlers 对应）。
import { getDb } from './db.js';

// ---------- 错误模型 ----------

export class AppError extends Error {
  constructor(status, message, externalMsg) {
    super(message);
    this.status = status;
    this.externalMsg = externalMsg || null; // 对外文案（internal/db 错误不暴露细节）
  }
}

export const badReq = (msg) => new AppError(400, msg);
export const forbidden = (msg = '无权访问') => new AppError(403, msg);
export const notFoundErr = () => new AppError(404, '资源不存在');
export const conflict = (msg) => new AppError(409, msg);
export const goneErr = (msg = '资源已丢失（密文文件缺失）') => new AppError(410, msg);
export const tooMany = (msg = '尝试过于频繁，请稍后再试') => new AppError(429, msg);
export const internalErr = (msg = '服务器内部错误') => new AppError(500, msg, '服务器内部错误');
export const dbErr = (msg = '数据库错误') => new AppError(500, msg, '数据库错误');
export const notImplemented = (feature) => new AppError(501, `待实现：${feature}`);

// ---------- 响应 ----------

export function writeJSON(res, status, obj) {
  const body = JSON.stringify(obj); // 不转义 HTML（与 Go SetEscapeHTML(false) 一致）
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

export function writeErr(res, status, msg) {
  writeJSON(res, status, { error: msg });
}

// sendError AppError → {error}；未知错误 → 500 通用文案（记日志）。
export function sendError(res, err) {
  if (err instanceof AppError) {
    if (err.status >= 500) console.error('服务器错误:', err.message);
    writeErr(res, err.status, err.externalMsg || err.message);
    return;
  }
  console.error('服务器错误:', err && err.stack || err);
  writeErr(res, 500, '服务器内部错误');
}

// ---------- 请求体 ----------

const JSON_BODY_LIMIT = 4 * 1024 * 1024; // 4MB（文章正文 + 特效远够）

export async function readJSONBody(req, limit = JSON_BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw badReq('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim() === '') throw badReq('请求格式错误');
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
    return v;
  } catch {
    throw badReq('请求格式错误');
  }
}

// readBodyRaw 读原始字节（限长）。
export async function readBodyRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw badReq(`内容超过 ${Math.floor(limit / 1024 / 1024)}MB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ---------- 客户端 IP（与 Rust likes.rs 一致） ----------

export function clientIP(req) {
  const cf = (req.headers['cf-connecting-ip'] || '').trim();
  if (cf !== '') return cf;
  const real = (req.headers['x-real-ip'] || '').trim();
  if (real !== '') return real;
  const xff = (req.headers['x-forwarded-for'] || '').trim();
  if (xff !== '') {
    const first = xff.split(',')[0].trim();
    if (first !== '') return first;
  }
  return 'unknown';
}

// ---------- 会话 ----------

export const SESSION_COOKIE = 'blog_admin';
export const SESSION_MAX_AGE_SECS = 60 * 60 * 24 * 7;

export function sessionCookie(token, secure) {
  let s = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECS}`;
  if (secure) s += '; Secure';
  return s;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function cookieValue(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// sessionValid 会话存在且未过期。
export function sessionValid(token) {
  if (!token) return false;
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token = ? AND expires_at > datetime(\'now\')').get(token);
  return !!row && row.n === 1;
}

// ---------- 登录限流（5 分钟窗口 30 次） ----------

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_TRY = 30;

export class LoginLimiter {
  constructor() {
    this.attempts = [];
  }

  prune(now) {
    const cut = now - LOGIN_WINDOW_MS;
    let i = 0;
    while (i < this.attempts.length && this.attempts[i] < cut) i++;
    if (i > 0) this.attempts = this.attempts.slice(i);
  }

  isLimited() {
    const now = Date.now();
    this.prune(now);
    return this.attempts.length >= LOGIN_MAX_TRY;
  }

  recordFailure() {
    const now = Date.now();
    this.prune(now);
    this.attempts.push(now);
  }

  reset() {
    this.attempts = [];
  }
}

// ---------- 路由 ----------

// createRouter 极简路由器：method + /path/{param} 模式。
// handler(ctx) —— ctx = { req, res, params, query, app }
export function createRouter() {
  const routes = [];

  const add = (method, pattern, handler, opts = {}) => {
    // 支持 router.get(path, {handler, admin:true}) 或 router.get(path, fn)
    if (handler && typeof handler === 'object' && typeof handler.handler === 'function') {
      opts = handler;
      handler = handler.handler;
    }
    const parts = pattern.split('/').filter(p => p !== '');
    routes.push({ method, parts, handler, opts });
  };

  return {
    get: (p, h, o) => add('GET', p, h, o),
    post: (p, h, o) => add('POST', p, h, o),
    put: (p, h, o) => add('PUT', p, h, o),
    delete: (p, h, o) => add('DELETE', p, h, o),

    // match 返回 {handler, opts, params} 或 null。
    match(method, pathname) {
      const segs = pathname.split('/').filter(p => p !== '');
      let pathMatched = false;
      for (const r of routes) {
        if (r.parts.length !== segs.length) continue;
        const params = {};
        let ok = true;
        for (let i = 0; i < r.parts.length; i++) {
          const rp = r.parts[i];
          if (rp.startsWith('{') && rp.endsWith('}')) {
            params[rp.slice(1, -1)] = decodeURIComponent(segs[i]);
          } else if (rp !== segs[i]) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        pathMatched = true;
        if (r.method === method) return { handler: r.handler, opts: r.opts, params };
        if (r.method === 'GET' && method === 'HEAD') return { handler: r.handler, opts: r.opts, params };
      }
      if (pathMatched) return { methodNotAllowed: true };
      return null;
    },
  };
}

// clamp 数值夹取。
export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
