// Xray 一键安装（与 Go handlers/xray.go 对应）：解析分享链接 → 生成配置 → sudo 助手安装。
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { badReq, internalErr, writeJSON, readJSONBody } from './http.js';
import { saveProxy, loadProxy, probeViaProxy, sqliteLocalNow } from './tg.js';
import { fileExists, writePrivate } from './fsutil.js';

let APP = null;

export function init(app) {
  APP = app;
}

// xrayHelperPath 助手路径（XRAY_HELPER 覆盖）。
export function xrayHelperPath() {
  const v = (process.env.XRAY_HELPER || '').trim();
  return v !== '' ? v : '/usr/local/bin/blog-xray-apply';
}

// pickFreePort 22000–32000 随机找空闲回环端口。
function pickFreePort() {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const attempt = () => {
      const port = 22000 + Math.floor(Math.random() * 10000);
      const srv = net.createServer();
      srv.once('error', () => {
        tries++;
        if (tries >= 40) reject(internalErr('无法找到空闲端口（22000–32000），请稍后重试'));
        else attempt();
      });
      srv.listen(port, '127.0.0.1', () => {
        srv.close(() => resolve(port));
      });
    };
    attempt();
  });
}

function validUUID(s) {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);
}

// queryParams 大小写不敏感取参。
function queryParams(q, key) {
  for (const k of q.keys()) {
    if (k.toLowerCase() === key.toLowerCase()) return { value: q.get(k), ok: true };
  }
  return { value: '', ok: false };
}

function paramOr(q, key, def) {
  const r = queryParams(q, key);
  return r.ok ? r.value : def;
}

function decodeBase64Any(s) {
  const attempts = [
    (v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && v.length % 4 === 0 ? Buffer.from(v, 'base64') : null,
    (v) => /^[A-Za-z0-9_-]+={0,2}$/.test(v) && v.length % 4 === 0 ? Buffer.from(v, 'base64url') : null,
    (v) => /^[A-Za-z0-9+/]+$/.test(v) ? Buffer.from(pad(v), 'base64') : null,
    (v) => /^[A-Za-z0-9_-]+$/.test(v) ? Buffer.from(pad(v), 'base64url') : null,
  ];
  for (const fn of attempts) {
    try {
      const out = fn(s);
      if (out && out.length > 0) return out;
    } catch { /* next */ }
  }
  return null;
}

function pad(v) {
  const rem = v.length % 4;
  return rem === 0 ? v : v + '='.repeat(4 - rem);
}

function parseUpstream(raw) {
  const uri = String(raw || '').trim();
  if (uri.startsWith('vless://')) return parseVless(uri);
  if (uri.startsWith('vmess://')) return parseVmess(uri);
  throw badReq('只支持 vless:// 或 vmess:// 分享链接（你通常在「客户端 → 复制分享链接」拿到）');
}

function parseVless(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw badReq('分享链接无法解析——请完整复制节点的分享链接');
  }
  const uuid = parsed.username ? decodeURIComponent(parsed.username) : '';
  const host = parsed.hostname;
  if (!host) throw badReq('分享链接缺少服务器地址');
  const portStr = parsed.port;
  if (!portStr) throw badReq('分享链接缺少端口（例如 :443）');
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) throw badReq('分享链接缺少端口（例如 :443）');
  const q = parsed.searchParams;
  const remark = decodeURIComponent(parsed.hash.slice(1) || '');

  if (!validUUID(uuid)) throw badReq('vless 链接里的 UUID 不合法');

  const network = paramOr(q, 'type', 'tcp').toLowerCase();
  let security = paramOr(q, 'security', 'none').toLowerCase();
  let sni = paramOr(q, 'sni', '');
  if (sni === '') sni = paramOr(q, 'host', host);
  if (sni === '') sni = host;
  const fp = paramOr(q, 'fp', 'chrome');
  const flow = paramOr(q, 'flow', '');

  if (!['ws', 'grpc', 'tcp', 'kcp', 'h2', 'http'].includes(network)) {
    throw badReq(`暂不支持的传输层：${network}（支持 tcp/ws/grpc/kcp/h2）`);
  }
  const stream = { network, security };

  if (security === 'tls') {
    const tlsObj = { serverName: sni };
    const fpR = queryParams(q, 'fp');
    if (fpR.ok) tlsObj.fingerprint = fpR.value;
    if (paramOr(q, 'allowInsecure', '') === '1') tlsObj.allowInsecure = true;
    stream.tlsSettings = tlsObj;
  } else if (security === 'reality') {
    const pbk = paramOr(q, 'pbk', '');
    if (pbk === '') throw badReq('Reality 节点缺少 pbk（公钥）——分享链接必须完整复制');
    stream.realitySettings = {
      serverName: sni,
      fingerprint: fp,
      publicKey: pbk,
      shortId: paramOr(q, 'sid', ''),
      spiderX: paramOr(q, 'spx', ''),
    };
  } else if (security !== 'none' && security !== '') {
    throw badReq(`暂不支持的 security：${security}（支持 none/tls/reality）`);
  }

  if (['ws', 'h2', 'http'].includes(network)) {
    let p = paramOr(q, 'path', '/');
    if (p === '') p = '/';
    const hostHdr = paramOr(q, 'host', host);
    stream.wsSettings = { path: p, host: hostHdr };
  } else if (network === 'grpc') {
    let service = paramOr(q, 'serviceName', '');
    if (service === '') service = paramOr(q, 'path', '');
    stream.grpcSettings = { serviceName: service };
  }

  const user = { id: uuid, encryption: 'none' };
  if (flow !== '') user.flow = flow;
  const outbound = {
    tag: 'blog-proxy',
    protocol: 'vless',
    settings: { vnext: [{ address: host, port, users: [user] }] },
    streamSettings: stream,
  };
  let label = `vless://${host}:${port}`;
  if (remark !== '') label = remark;
  return { outbound, label, upstreamHost: host };
}

function parseVmess(uri) {
  let payload = uri.slice('vmess://'.length);
  const hashIdx = payload.indexOf('#');
  if (hashIdx >= 0) payload = payload.slice(0, hashIdx);
  payload = payload.trim();
  const decoded = decodeBase64Any(payload);
  if (!decoded) throw badReq('vmess 链接内容不是合法的 base64 —— 请完整复制分享链接');
  let v;
  try {
    v = JSON.parse(decoded.toString('utf8'));
  } catch {
    throw badReq('vmess 链接内容不是合法的 JSON');
  }
  if (!v || typeof v !== 'object') throw badReq('vmess 链接内容不是合法的 JSON');
  const strOf = (key) => (typeof v[key] === 'string' ? v[key] : '');
  const host = strOf('add');
  if (host === '') throw badReq('vmess 链接缺少服务器地址 add');
  let port = -1;
  if (typeof v.port === 'number' && Number.isInteger(v.port) && v.port >= 0 && v.port <= 65535) {
    port = v.port;
  } else if (typeof v.port === 'string' && /^\d+$/.test(v.port)) {
    const n = Number.parseInt(v.port, 10);
    if (n >= 0 && n <= 65535) port = n;
  }
  if (port < 0) throw badReq('vmess 链接缺少端口 port');
  const uuid = strOf('id');
  if (!validUUID(uuid)) throw badReq('vmess 链接里的 UUID 不合法');
  const network = strOf('net').toLowerCase();
  const tls = strOf('tls').toLowerCase();
  let sni = strOf('sni');
  if (sni === '') sni = strOf('host');
  if (sni === '') sni = host;
  const pathRaw = strOf('path');
  const p = pathRaw === '' ? '/' : pathRaw;
  const headerHost = strOf('host');
  const remark = strOf('ps');

  if (!['ws', 'grpc', 'tcp', '', 'kcp', 'h2', 'http'].includes(network)) {
    throw badReq(`暂不支持的传输层：${network}（支持 tcp/ws/grpc/kcp/h2）`);
  }
  const sec = tls === 'tls' ? 'tls' : 'none';
  const stream = { network, security: sec };
  if (network === 'ws' || network === 'http') {
    stream.wsSettings = { path: p, host: headerHost };
  } else if (network === 'grpc') {
    stream.grpcSettings = { serviceName: p };
  }
  if (tls === 'tls') {
    const tlsObj = { serverName: sni };
    const fp = strOf('fp');
    if (fp !== '') tlsObj.fingerprint = fp;
    if (strOf('allowInsecure') === '1') tlsObj.allowInsecure = true;
    stream.tlsSettings = tlsObj;
  }

  const outbound = {
    tag: 'blog-proxy',
    protocol: 'vmess',
    settings: { vnext: [{ address: host, port, users: [{ id: uuid, alterId: 0, security: 'auto' }] }] },
    streamSettings: stream,
  };
  let label = `vmess://${host}:${port}`;
  if (remark !== '') label = remark;
  return { outbound, label, upstreamHost: host };
}

function buildXrayConfig(outbound, socksPort) {
  return {
    log: { loglevel: 'warning' },
    inbounds: [{
      tag: 'blog-socks',
      listen: '127.0.0.1',
      port: socksPort,
      protocol: 'socks',
      settings: { auth: 'noauth', udp: false },
    }],
    outbounds: [outbound, { protocol: 'freedom', tag: 'direct' }],
  };
}

function xrayStateDirFor(uploadDir) {
  const parent = path.dirname(path.normalize(uploadDir));
  if (parent === '' || parent === '.' || parent === path.sep) return '/var/lib/blog';
  return parent;
}

// runHelper 写请求并调用 root 助手，返回结果 JSON。
function runHelper(payload, timeoutSecs) {
  return new Promise((resolve, reject) => {
    const stateDir = xrayStateDirFor(APP.cfg.uploadDir);
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o755 });
    } catch (e) {
      reject(internalErr(`写 ${stateDir}: ${e.message}`));
      return;
    }
    const requestPath = path.join(stateDir, 'xray-request.json');
    try {
      writePrivate(requestPath, JSON.stringify(payload, null, '  '), 0o600);
    } catch (e) {
      reject(e);
      return;
    }
    const resultPath = path.join(stateDir, 'xray-result.json');
    try { fs.unlinkSync(resultPath); } catch { /* noop */ }

    const helper = xrayHelperPath();
    if (!fileExists(helper)) {
      reject(internalErr(`未安装 Xray 助手 ${helper}（请重新运行 deploy/install.sh 后再试）`));
      return;
    }
    execFile('sudo', ['-n', helper, requestPath], {
      timeout: timeoutSecs * 1000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 << 20,
    }, (err, stdout, stderr) => {
      const stderrStr = String(stderr || '');
      if (err && err.killed) {
        reject(internalErr(`Xray 助手超时（${timeoutSecs}s），请查看 journalctl -u xray 与 ${resultPath}`));
        return;
      }
      let data;
      try {
        data = fs.readFileSync(resultPath, 'utf8');
      } catch {
        if (err) {
          // 退出但没写结果 → 统一报错
          const code = err.code !== undefined && err.code !== null ? String(err.code) : '?';
          let msg = stderrStr;
          if ([...msg].length > 600) msg = [...msg].slice(0, 600).join('');
          reject(internalErr(`Xray 助手没有写出结果（退出码 ${code}）：${msg}`));
          return;
        }
        reject(internalErr(`Xray 助手没有写出结果（退出码 ?）：${stderrStr.slice(0, 600)}`));
        return;
      }
      let result;
      try {
        result = JSON.parse(data);
      } catch (e) {
        reject(internalErr(`Xray 助手结果不是合法 JSON：${e.message}`));
        return;
      }
      resolve(result);
    });
  });
}

export async function xrayInstall(ctx) {
  const input = await readJSONBody(ctx.req);
  if (!input.disclaimerAccepted) {
    writeJSON(ctx.res, 400, { error: '请先阅读并勾选法律免责声明' });
    return;
  }
  const uri = String(input.upstreamUri || '').trim();
  if (uri === '') {
    writeJSON(ctx.res, 400, { error: '请粘贴境外节点的 vless:// 或 vmess:// 分享链接' });
    return;
  }
  if ([...uri].length > 2048) {
    writeJSON(ctx.res, 400, { error: '分享链接过长' });
    return;
  }
  const { outbound, label, upstreamHost } = parseUpstream(uri);
  const port = await pickFreePort();
  const xConfig = buildXrayConfig(outbound, port);

  const stateDir = xrayStateDirFor(APP.cfg.uploadDir);
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o755 });
  } catch (e) {
    throw internalErr(e.message);
  }
  const staged = path.join(stateDir, 'xray-staged-config.json');
  try {
    writePrivate(staged, JSON.stringify(xConfig, null, '  '), 0o600);
  } catch (e) {
    throw e;
  }
  const result = await runHelper({ action: 'install', staged_config: staged, socks_port: port }, 300);
  if (!result.ok) {
    let errMsg = typeof result.error === 'string' && result.error !== '' ? result.error : '未知错误';
    const logMsg = typeof result.log === 'string' && result.log !== '' ? result.log : '';
    if (logMsg === '') throw internalErr(`Xray 安装失败：${errMsg}`);
    throw internalErr(`Xray 安装失败：${errMsg}（${logMsg}）`);
  }
  const version = typeof result.version === 'string' ? result.version : '';
  const urlStr = `socks5://127.0.0.1:${port}`;
  saveProxy({
    mode: 'xray',
    url: urlStr,
    xray: { upstream_host: upstreamHost, port, version, installed_at: sqliteLocalNow() },
  });
  const via = await probeViaProxy();
  writeJSON(ctx.res, 200, { ok: true, label, proxy: loadProxy(), proxy_ok: via });
}

export async function xrayUninstall(ctx) {
  const result = await runHelper({ action: 'uninstall' }, 60);
  if (!result.ok) {
    const errMsg = typeof result.error === 'string' && result.error !== '' ? result.error : '未知错误';
    throw internalErr(`Xray 卸载失败：${errMsg}`);
  }
  const cur = loadProxy();
  if (cur.mode === 'xray') saveProxy({ mode: 'none' });
  writeJSON(ctx.res, 200, { ok: true, proxy: loadProxy() });
}
