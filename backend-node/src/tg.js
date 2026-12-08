// Telegram 访问代理 + Bot API 客户端（与 Go handlers/tg.go 对应）。
// - 代理配置存 meta 键 tg_proxy（JSON）：{ mode: "none"|"socks5"|"http"|"xray", url?, xray? }
// - SOCKS5 手写拨号（远端解析 ≈ socks5h）；HTTP 代理走 CONNECT 隧道
// - 用户显式配置代理但不可用 → TG 请求直接失败（不静默回落直连）
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { getMeta, upsertMeta } from './db.js';
import { badReq, internalErr, writeJSON, readJSONBody, AppError } from './http.js';

let APP = null;

export function init(app) {
  APP = app;
}

export function fileExists(path) {
  try {
    return require_fs().existsSync(path);
  } catch {
    return false;
  }
}

import fs from 'node:fs';
function require_fs() {
  return fs;
}

// ---------- 代理配置 ----------

export function loadProxy() {
  const raw = getMeta('tg_proxy');
  if (raw === null || raw === '') return { mode: 'none' };
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object' || typeof p.mode !== 'string') return { mode: 'none' };
    return p;
  } catch {
    return { mode: 'none' };
  }
}

export function saveProxy(p) {
  upsertMeta('tg_proxy', JSON.stringify(p));
}

function directProxy() {
  return { mode: 'none' };
}

// validateProxyURL 校验并规范化代理 URL（错误文案与 Go/Rust 逐字一致）。
export function validateProxyURL(mode, raw) {
  const v = String(raw || '').trim();
  if (v === '') throw badReq('代理地址不能为空');
  if ([...v].length > 300) throw badReq('代理地址过长（最多 300 字符）');
  let u;
  try {
    u = new URL(v);
  } catch {
    u = null;
  }
  if (!u || !u.protocol || u.protocol === '') {
    throw badReq('代理地址无法解析（示例：socks5://127.0.0.1:1080 或 http://user:pass@127.0.0.1:8080）');
  }
  if (!u.hostname) throw badReq('代理地址缺少主机名');
  if (mode === 'socks5') {
    if (u.protocol !== 'socks5:' && u.protocol !== 'socks5h:') {
      throw badReq('SOCKS 模式只支持 socks5:// 或 socks5h://');
    }
  } else if (mode === 'http') {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw badReq('HTTP 模式只支持 http:// 或 https://');
    }
  } else {
    throw badReq('未知代理模式（socks5 | http | none）');
  }
  if (!u.port) throw badReq('代理地址需要显式端口号（例如 socks5://127.0.0.1:1080）');
  return v;
}

// ---------- 拨号 ----------

// socks5Handshake 在已连接的 socket 上完成 SOCKS5 握手（含用户名密码认证），目标远端解析。
function socks5Handshake(sock, host, port, auth) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let step = 0;
    const methods = auth ? [0x00, 0x02] : [0x00];
    const cleanup = () => {
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
    };
    const onError = (e) => { cleanup(); reject(e); };
    const onClose = () => { cleanup(); reject(new Error('代理连接被关闭')); };
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      try {
        if (step === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05) throw new Error('SOCKS5 版本不匹配');
          if (buf[1] === 0xff) throw new Error('SOCKS5 代理拒绝认证');
          if (buf[1] === 0x02) {
            // 用户名密码认证（RFC1929）
            step = 1;
            buf = buf.slice(2);
            const user = Buffer.from(auth.username, 'utf8');
            const pass = Buffer.from(auth.password, 'utf8');
            sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
            return;
          }
          if (buf[1] !== 0x00) throw new Error('SOCKS5 代理要求不支持的认证方式');
          buf = buf.slice(2);
          step = 2;
          sendConnect();
          return;
        }
        if (step === 1) {
          if (buf.length < 2) return;
          if (buf[1] !== 0x00) throw new Error('SOCKS5 用户名密码认证失败');
          buf = buf.slice(2);
          step = 2;
          sendConnect();
          return;
        }
        if (step === 2) {
          if (buf.length < 4) return;
          if (buf[1] !== 0x00) {
            const codes = { 1: '一般失败', 2: '规则不允许', 3: '网络不可达', 4: '主机不可达', 5: '连接被拒' };
            throw new Error(`SOCKS5 连接失败：${codes[buf[1]] || `错误码 ${buf[1]}`}`);
          }
          const atyp = buf[3];
          let need = 4;
          if (atyp === 0x01) need += 4 + 2;
          else if (atyp === 0x03) need += 1 + buf[4] + 2;
          else if (atyp === 0x04) need += 16 + 2;
          else throw new Error('SOCKS5 返回未知地址类型');
          if (buf.length < need) return;
          cleanup();
          resolve();
        }
      } catch (e) {
        cleanup();
        reject(e);
      }
    };
    function sendConnect() {
      const hostBuf = Buffer.from(host, 'utf8');
      const req = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
        hostBuf,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ]);
      sock.write(req);
    }
    sock.on('data', onData);
    sock.on('error', onError);
    sock.on('close', onClose);
    // 发送版本 + 方法
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
  });
}

// dialThroughProxy 按当前代理配置拨到 targetHost:targetPort，返回可直接用于 http(s).request 的已连接 socket。
async function dialThroughProxy(targetHost, targetPort, timeoutMs) {
  const p = loadProxy();
  const mode = p.mode;
  if (mode === 'none' || mode === undefined || !p.url) return null; // null = 直连
  let pu;
  try {
    pu = new URL(p.url);
  } catch {
    throw internalErr(`${mode === 'http' ? 'HTTP' : mode === 'socks5' ? 'SOCKS5' : 'Xray（本地 SOCKS）'} 代理地址无效，请到「设置 → Telegram 代理」修正`);
  }
  const label = mode === 'http' ? 'HTTP' : mode === 'socks5' ? 'SOCKS5' : 'Xray（本地 SOCKS）';
  const proxyHost = pu.hostname;
  const proxyPort = Number(pu.port);
  const auth = pu.username ? { username: decodeURIComponent(pu.username), password: decodeURIComponent(pu.password || '') } : null;

  const sock = await new Promise((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`${label} 代理连接超时`));
    }, timeoutMs);
    s.once('connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
  sock.setTimeout(timeoutMs);

  if (mode === 'http') {
    // CONNECT 隧道
    await new Promise((resolve, reject) => {
      const headers = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
      if (auth) {
        const cred = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
        headers.push(`Proxy-Authorization: Basic ${cred}`);
      }
      headers.push('', '');
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        cleanup();
        const head = buf.slice(0, idx).toString('latin1');
        const m = /^HTTP\/1\.\d (\d{3})/.exec(head);
        if (m && Number(m[1]) >= 200 && Number(m[1]) < 300) resolve();
        else reject(new Error(`HTTP 代理 CONNECT 失败：${head.split('\r\n')[0]}`));
      };
      const cleanup = () => {
        sock.off('data', onData);
        sock.off('error', onError);
        sock.off('close', onClose);
      };
      const onError = (e) => { cleanup(); reject(e); };
      const onClose = () => { cleanup(); reject(new Error('HTTP 代理连接被关闭')); };
      sock.on('data', onData);
      sock.on('error', onError);
      sock.on('close', onClose);
      sock.write(headers.join('\r\n'));
    });
    return sock;
  }

  // socks5 / xray
  try {
    await socks5Handshake(sock, targetHost, targetPort, auth);
  } catch (e) {
    sock.destroy();
    throw internalErr(`${label} 代理地址无效（${e.message}），请到「设置 → Telegram 代理」修正`);
  }
  return sock;
}

// ---------- HTTP 请求（直连 fetch / 代理手工隧道） ----------

async function readLimited(res, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) throw internalErr('telegram 响应过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function requestDirect(urlStr, { method = 'POST', headers = {}, body = null, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(urlStr, { method, headers, body, signal: ctrl.signal })
    .finally(() => clearTimeout(timer));
}

function requestViaSocket(targetUrl, sock, { method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const isTls = u.protocol === 'https:';
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error('telegram 请求超时')), timeoutMs);
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    const startReq = (conn) => {
      const mod = isTls ? https : http;
      const req = mod.request(u, {
        method,
        headers,
        agent: undefined,
        createConnection: () => conn,
      }, (res) => {
        readLimited(res, 64 << 20).then(
          (buf) => finish(resolve, { status: res.statusCode, headers: res.headers, body: buf }),
          (e) => finish(reject, e),
        );
      });
      req.on('error', (e) => finish(reject, e));
      if (body) req.write(body);
      req.end();
    };

    if (isTls) {
      const ts = tls.connect({ socket: sock, servername: u.hostname }, () => startReq(ts));
      ts.once('error', fail);
    } else {
      startReq(sock);
    }
  });
}

// tgRequest 统一入口：代理可用则走隧道，否则直连 fetch。
async function tgRequest(targetUrl, opts) {
  const p = loadProxy();
  const hasProxy = p.mode && p.mode !== 'none' && p.url;
  if (!hasProxy) {
    const res = await requestDirect(targetUrl, opts);
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  }
  const u = new URL(targetUrl);
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  const sock = await dialThroughProxy(u.hostname, port, opts.timeoutMs);
  if (!sock) {
    const res = await requestDirect(targetUrl, opts);
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  }
  try {
    const res = await requestViaSocket(targetUrl, sock, opts);
    return { status: res.status, body: res.body };
  } catch (e) {
    sock.destroy();
    throw e;
  }
}

// ---------- Bot API ----------

function tgToken() {
  return getMeta('tg_bot_token') || '';
}

function tgChatID() {
  return getMeta('tg_chat_id') || '';
}

function parsePayload(raw, method, withRetry) {
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch (e) {
    throw internalErr(`telegram api ${method} json: ${e.message}`);
  }
  return payload;
}

function tgErrorFrom(payload, status, method, withRetry) {
  let desc = payload.description || '';
  if (desc === '') desc = 'unknown error';
  let retry = '';
  if (withRetry && payload.parameters && payload.parameters.retry_after !== undefined && payload.parameters.retry_after !== null) {
    retry = `（${payload.parameters.retry_after}s 后重试）`;
  }
  return badReq(`Telegram 错误：${desc}${retry}`);
}

// tgAPICall POST JSON/body 到 TG API。
async function tgAPICall(method, body, contentType, withRetry, limit = 32 << 20) {
  const url = `https://api.telegram.org/bot${tgToken()}/${method}`;
  let payloadBody = body;
  let ct = contentType;
  if (!payloadBody) {
    payloadBody = Buffer.from('{}');
    ct = 'application/json';
  }
  const res = await tgRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': ct },
    body: payloadBody,
    timeoutMs: 60_000,
  });
  if (res.body.length > limit) throw internalErr(`telegram api ${method} json: 响应过大`);
  const payload = parsePayload(res.body, method, withRetry);
  if (res.status < 200 || res.status >= 300 || !payload.ok) {
    throw tgErrorFrom(payload, res.status, method, withRetry);
  }
  return payload.result || {};
}

// tgAPI JSON 参数调用。
async function tgAPI(method, params) {
  const raw = Buffer.from(JSON.stringify(params || {}), 'utf8');
  return tgAPICall(method, raw, 'application/json', true);
}

// tgCallAs 用指定 token 调用（不落库，无 retry 后缀）。
export async function tgCallAsPublic(token, method, params) {
  return tgCallAs(token, method, params);
}

async function tgCallAs(token, method, params) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const raw = Buffer.from(JSON.stringify(params || {}), 'utf8');
  const res = await tgRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw,
    timeoutMs: 60_000,
  });
  if (res.body.length > 8 << 20) throw internalErr(`telegram api ${method} json: 响应过大`);
  const payload = parsePayload(res.body, method, false);
  if (res.status < 200 || res.status >= 300 || !payload.ok) {
    throw tgErrorFrom(payload, res.status, method, false);
  }
  return payload.result || {};
}

// tgProbe getMe + getChat（只读）。
export async function tgProbe(app, token, chatID) {
  const me = await tgCallAs(token, 'getMe', null);
  const username = typeof me.username === 'string' ? me.username : '';
  const chat = await tgCallAs(token, 'getChat', { chat_id: chatID });
  let title = '';
  for (const k of ['title', 'username', 'first_name']) {
    if (typeof chat[k] === 'string' && chat[k] !== '') {
      title = chat[k];
      break;
    }
  }
  if (title === '') title = chatID;
  return { bot: username, chat: title };
}

// tgSendDocument 上传密文到 TG → {fileID, messageID}。
export async function tgSendDocument(token, chatID, filename, data, caption) {
  const url = `https://api.telegram.org/bot${token}/sendDocument`;
  const fd = new FormData();
  fd.append('chat_id', chatID);
  fd.append('caption', caption);
  fd.append('document', new Blob([data]), filename);
  const body = Buffer.from(await fd.arrayBuffer());
  const ct = fd.headers.get('content-type');
  const res = await tgRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': ct },
    body,
    timeoutMs: 60_000,
  });
  if (res.body.length > 64 << 20) throw internalErr('telegram api sendDocument json: 响应过大');
  const payload = parsePayload(res.body, 'sendDocument', true);
  if (res.status < 200 || res.status >= 300 || !payload.ok) {
    throw tgErrorFrom(payload, res.status, 'sendDocument', true);
  }
  const result = payload.result || {};
  const doc = result.document;
  if (!doc || typeof doc.file_id !== 'string' || doc.file_id === '') {
    throw internalErr('telegram sendDocument 响应缺少 document');
  }
  const messageID = typeof result.message_id === 'number' ? result.message_id : 0;
  return { fileID: doc.file_id, messageID };
}

// tgDownload getFile 回源下载（file_id → 密文 bytes）。
export async function tgDownload(token, fileID) {
  const result = await tgCallAs(token, 'getFile', { file_id: fileID });
  const filePath = typeof result.file_path === 'string' ? result.file_path : '';
  if (filePath === '') throw internalErr('telegram getFile 响应缺少 file_path');
  const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const res = await tgRequest(url, { method: 'GET', headers: {}, body: null, timeoutMs: 120_000 });
  if (res.status < 200 || res.status >= 300) {
    throw internalErr(`telegram 下载失败：HTTP ${res.status}`);
  }
  if (res.body.length > 64 << 20) throw internalErr('telegram 下载失败：响应过大');
  return res.body;
}

// tgDeleteMessage 删除 TG 消息（best-effort）。
export async function tgDeleteMessage(token, chatID, messageID) {
  await tgCallAs(token, 'deleteMessage', { chat_id: chatID, message_id: String(messageID) });
}

// probeDirect 直连 TG 是否可达（5s，任何 HTTP 响应算可用）。
export async function probeDirect() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://api.telegram.org/', { signal: ctrl.signal });
    clearTimeout(t);
    void res;
    return true;
  } catch {
    return false;
  }
}

// probeViaProxy 当前代理是否可达 TG；未配置 → null。
export async function probeViaProxy() {
  const p = loadProxy();
  if (p.mode === 'none' || !p.url) return null;
  try {
    const u = new URL('https://api.telegram.org/');
    const sock = await dialThroughProxy(u.hostname, 443, 6000);
    if (!sock) return true;
    await requestViaSocket('https://api.telegram.org/', sock, {
      method: 'GET', headers: {}, body: null, timeoutMs: 6000,
    });
    return true;
  } catch {
    return false;
  }
}

// ---------- 管理端端点 ----------

export async function tgProxyPut(ctx) {
  const input = await readJSONBody(ctx.req);
  const mode = String(input.mode || '');
  if (mode === 'none') {
    saveProxy(directProxy());
  } else if (mode === 'socks5' || mode === 'http') {
    const raw = input.url !== undefined && input.url !== null ? String(input.url) : '';
    const v = validateProxyURL(mode, raw);
    saveProxy({ mode, url: v });
  } else if (mode === 'xray') {
    writeJSON(ctx.res, 400, { error: 'Xray 模式请使用下面的「安装 Xray 并启用」按钮（需要填入境外节点 URI）' });
    return;
  } else {
    writeJSON(ctx.res, 400, { error: `未知代理模式：${mode}（none | socks5 | http）` });
    return;
  }
  const via = await probeViaProxy();
  writeJSON(ctx.res, 200, { ok: true, proxy: loadProxy(), proxy_ok: via });
}

export async function tgProxyDelete(ctx) {
  const cur = loadProxy();
  if (cur.mode === 'xray') {
    writeJSON(ctx.res, 400, { error: '当前代理是 Xray（本机 SOCKS 入站）。请使用「卸载 Xray」一并清理；若只想暂时停用，可选择 http/none 并保留安装' });
    return;
  }
  saveProxy(directProxy());
  writeJSON(ctx.res, 200, { ok: true, proxy: loadProxy() });
}

export async function tgProxyProbe(ctx) {
  const direct = await probeDirect();
  const via = await probeViaProxy();
  writeJSON(ctx.res, 200, {
    direct_ok: direct,
    proxy_ok: via,
    probed_at: sqliteLocalNow(),
  });
}

// sqliteLocalNow 对齐 SQLite datetime('now','localtime') 格式。
export function sqliteLocalNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
