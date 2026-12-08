// 域名 / CDN（Cloudflare 小黄云）绑定：校验 + Nginx 配置生成 + 特权应用（与 Go handlers/domain.go 对应）。
// 安全模型：后端低权限，只「写请求 + 调用 sudo 助手」；失败即回滚。
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { badReq, internalErr, writeJSON, readJSONBody } from './http.js';
import { getMeta, upsertMeta } from './db.js';
import { fileExists, writePrivate } from './fsutil.js';

let APP = null;

export function init(app) {
  APP = app;
}

const CF_HTTP_PORTS = [80, 8080, 8880, 2052, 2082, 2086, 2095];
const CF_HTTPS_PORTS = [443, 2053, 2083, 2087, 2096, 8443];
const CF_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];
const CF_V6 = [
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
];
const CDNS = ['none', 'cloudflare', 'custom'];
const SSL_MODES = ['auto', 'flexible', 'full', 'strict'];
const IP_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'true-client-ip'];

function takeRunes(s, n) {
  const arr = [...s];
  return arr.length <= n ? s : arr.slice(0, n).join('');
}

function u16ListDebug(list) {
  return `[${list.join(', ')}]`;
}

function isValidHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (h === '' || h.length > 253) return false;
  const labels = h.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label === '' || label.length > 63) return false;
    if (label[0] === '-' || label[label.length - 1] === '-') return false;
    if (!/^[a-z0-9-]+$/.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  if (tld.length < 2) return false;
  if (!/^[a-z]+$/.test(tld)) return false;
  return true;
}

export function defaultDomainSettings() {
  return {
    mode: 'domain',
    userHost: '',
    adminHost: '',
    cdn: 'none',
    cdnName: '',
    sslMode: 'auto',
    cfHttpPort: 80,
    cfHttpsPort: 443,
    realIpHeader: 'cf-connecting-ip',
    cfOnly: false,
    adminOrigin: null,
  };
}

// domainFromJSON 解析 meta.domain_config（缺键用默认值，坏 JSON → 默认）。
export function domainFromJSON(raw) {
  const out = defaultDomainSettings();
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!m || typeof m !== 'object') return out;
  const d = { ...defaultDomainSettings(), ...m };
  out.mode = d.mode;
  out.userHost = d.userHost;
  out.adminHost = d.adminHost;
  out.cdn = d.cdn;
  out.cdnName = d.cdnName;
  out.sslMode = d.sslMode;
  out.cfHttpPort = Number(d.cfHttpPort) || 0;
  out.cfHttpsPort = Number(d.cfHttpsPort) || 0;
  out.realIpHeader = d.realIpHeader;
  out.cfOnly = !!d.cfOnly;
  out.adminOrigin = d.adminOrigin && typeof d.adminOrigin === 'object' ? d.adminOrigin : null;
  return out;
}

// normalizeDomain 校验 + 规范化 → {settings, warnings}（文案与 Rust/Go 逐字一致）。
export function normalizeDomain(input, backendPort) {
  const warnings = [];
  const s = { ...defaultDomainSettings(), ...input };
  s.adminOrigin = input.adminOrigin && typeof input.adminOrigin === 'object' ? { ...input.adminOrigin } : null;

  s.userHost = String(s.userHost || '').trim().toLowerCase();
  s.adminHost = String(s.adminHost || '').trim().toLowerCase();
  if (s.mode !== 'ip') s.mode = 'domain';
  if (!isValidHost(s.userHost)) throw badReq(`无效的用户端域名：${s.userHost}`);
  if (s.adminHost === s.userHost) s.adminHost = '';
  if (s.adminHost !== '' && !isValidHost(s.adminHost)) throw badReq(`无效的管理端域名：${s.adminHost}`);
  if (!CDNS.includes(s.cdn)) s.cdn = 'none';
  if (s.cdn !== 'none' && s.mode === 'ip') {
    s.mode = 'domain';
    warnings.push('CDN 代理必须使用域名，已自动切换为域名模式');
  }
  s.cdnName = takeRunes(String(s.cdnName || '').trim(), 40);
  if (s.cdnName === '') {
    if (s.cdn === 'cloudflare') s.cdnName = 'Cloudflare';
    else if (s.cdn === 'custom') s.cdnName = '第三方 CDN';
  }

  s.cfHttpPort = Number(s.cfHttpPort) || 0;
  s.cfHttpsPort = Number(s.cfHttpsPort) || 0;

  if (!SSL_MODES.includes(s.sslMode)) {
    s.sslMode = s.cdn === 'none' ? 'auto' : 'flexible';
  }
  if (s.cdn === 'none') {
    s.sslMode = 'auto';
    s.cfHttpPort = 80;
    s.cfHttpsPort = 443;
  } else {
    if (s.sslMode === 'auto') s.sslMode = 'flexible';
    if (s.cfHttpPort === s.cfHttpsPort) throw badReq('回源 HTTP 与 HTTPS 端口不能相同');
  }
  if (s.cfHttpPort === 0 || s.cfHttpsPort === 0 || s.cfHttpPort > 65535 || s.cfHttpsPort > 65535) {
    throw badReq('端口必须为 1–65535');
  }
  if (s.cfHttpPort === backendPort || s.cfHttpsPort === backendPort) {
    throw badReq(`回源端口不能占用后端服务端口 ${backendPort}`);
  }
  if (s.cdn === 'cloudflare') {
    if (!CF_HTTP_PORTS.includes(s.cfHttpPort)) {
      warnings.push(`CF 橙云不放行 HTTP ${s.cfHttpPort}（常见可用：${u16ListDebug(CF_HTTP_PORTS)}）——除非使用 Spectrum/企业版，否则请改端口`);
    }
    if (!CF_HTTPS_PORTS.includes(s.cfHttpsPort)) {
      warnings.push(`CF 橙云不放行 HTTPS ${s.cfHttpsPort}（常见可用：${u16ListDebug(CF_HTTPS_PORTS)}）——除非使用 Spectrum/企业版，否则请改端口`);
    }
  }
  if (!IP_HEADERS.includes(s.realIpHeader)) {
    s.realIpHeader = s.cdn === 'cloudflare' ? 'cf-connecting-ip' : 'x-forwarded-for';
  }

  // 管理端独立回源
  if (s.adminOrigin) {
    const admin = s.adminOrigin;
    if (s.adminHost === '') throw badReq('管理端独立回源需要填写不同的管理端域名');
    if (!CDNS.includes(admin.cdn)) admin.cdn = 'none';
    admin.sslMode = String(admin.sslMode || '');
    admin.cfHttpPort = Number(admin.cfHttpPort) || 0;
    admin.cfHttpsPort = Number(admin.cfHttpsPort) || 0;
    if (!SSL_MODES.includes(admin.sslMode)) {
      admin.sslMode = admin.cdn === 'none' ? 'auto' : 'flexible';
    }
    if (admin.cdn === 'none') {
      admin.sslMode = 'auto';
      admin.cfHttpPort = 80;
      admin.cfHttpsPort = 443;
    }
    admin.cdnName = takeRunes(String(admin.cdnName || '').trim(), 40);
    if (admin.cdnName === '' && admin.cdn !== 'none') {
      admin.cdnName = admin.cdn === 'cloudflare' ? 'Cloudflare' : '第三方 CDN';
    }
    if (admin.cfHttpPort === 0 || admin.cfHttpsPort === 0 || admin.cfHttpPort > 65535 || admin.cfHttpsPort > 65535) {
      throw badReq('管理端端口必须为 1–65535');
    }
    if (admin.cfHttpPort === admin.cfHttpsPort) throw badReq('管理端回源 HTTP 与 HTTPS 端口不能相同');
    if (admin.cfHttpPort === backendPort || admin.cfHttpsPort === backendPort) {
      throw badReq(`管理端回源端口不能占用后端服务端口 ${backendPort}`);
    }
    if (!IP_HEADERS.includes(admin.realIpHeader)) {
      admin.realIpHeader = admin.cdn === 'cloudflare' ? 'cf-connecting-ip' : 'x-forwarded-for';
    }
    if (s.cfHttpPort === admin.cfHttpPort) throw badReq(`用户端与管理端的 HTTP 回源端口冲突（${s.cfHttpPort}）`);
    if (s.cfHttpsPort === admin.cfHttpsPort) throw badReq(`用户端与管理端的 HTTPS 回源端口冲突（${s.cfHttpsPort}）`);
    for (const u of [s.cfHttpPort, s.cfHttpsPort]) {
      for (const ad of [admin.cfHttpPort, admin.cfHttpsPort]) {
        if (u === ad) throw badReq(`用户端与管理端回源端口冲突（${u}）`);
      }
    }
    if (admin.cdn === 'cloudflare') {
      if (!CF_HTTP_PORTS.includes(admin.cfHttpPort)) warnings.push(`管理端：CF 橙云不放行 HTTP ${admin.cfHttpPort}`);
      if (!CF_HTTPS_PORTS.includes(admin.cfHttpsPort)) warnings.push(`管理端：CF 橙云不放行 HTTPS ${admin.cfHttpsPort}`);
    }
    if (admin.sslMode === 'strict') {
      warnings.push('管理端 Strict 需要有效 Origin CA 证书（可上传，或填 CF API Token 自动签发）');
    }
  }

  if (s.sslMode === 'strict') warnings.push('Strict 需要受信源站证书（如 Cloudflare Origin CA），否则回源失败');
  if (s.sslMode === 'flexible') warnings.push('Flexible 回源为 HTTP，源站不跳转 HTTPS（避免重定向循环）');
  if (s.cfOnly && s.cdn !== 'cloudflare') warnings.push('仅允许 CF 节点回源仅在 Cloudflare 模式下生效');
  return { settings: s, warnings };
}

function bindPort(bind) {
  const i = String(bind || '').lastIndexOf(':');
  if (i < 0) return 8080;
  const p = Number.parseInt(bind.slice(i + 1), 10);
  if (!Number.isFinite(p) || p <= 0 || p > 65535) return 8080;
  return p;
}

// ---------- Nginx 生成 ----------

function certPaths(host, which, cdn) {
  if (cdn === 'none') {
    return [`/etc/letsencrypt/live/${host}/fullchain.pem`, `/etc/letsencrypt/live/${host}/privkey.pem`];
  }
  return [`/var/lib/blog/certs/${which}.pem`, `/var/lib/blog/certs/${which}.key`];
}

function domainProxyHeaders(cloudflare) {
  const lines = [
    '    proxy_set_header Host $host;',
    '    proxy_set_header X-Real-IP $remote_addr;',
    '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '    proxy_set_header X-Forwarded-Proto $scheme;',
    '    proxy_set_header X-Forwarded-Host $host;',
  ];
  if (cloudflare) lines.push('    proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;');
  return lines;
}

function domainSecurityHeaders(hsts) {
  const lines = [
    '    add_header X-Content-Type-Options "nosniff" always;',
    '    add_header Referrer-Policy "no-referrer" always;',
  ];
  if (hsts) lines.push('    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;');
  return lines;
}

function cfAllowBlock(indent) {
  const lines = [];
  for (const r of CF_V4) lines.push(`${indent}    allow ${r};`);
  for (const r of CF_V6) lines.push(`${indent}    allow ${r};`);
  lines.push(`${indent}    deny all;`);
  return lines;
}

function renderEndpoint(out, host, which, o, backendPort) {
  const cdnOn = o.cdn !== 'none';
  const cloudflare = o.cdn === 'cloudflare';
  const hsts = !cdnOn;

  const proxyLocation = (indent) => {
    out.push(`${indent}location / {`);
    if (o.cfOnly && cloudflare) out.push(...cfAllowBlock(indent));
    out.push(
      `${indent}    proxy_pass http://127.0.0.1:${backendPort};`,
      `${indent}    proxy_http_version 1.1;`,
      `${indent}    proxy_set_header Connection "";`,
    );
    for (const line of domainProxyHeaders(cloudflare)) out.push(indent + line);
    out.push(
      `${indent}    proxy_read_timeout 60s;`,
      `${indent}}`,
    );
    out.push(
      `${indent}location ~* \\.(css|js|svg|png|jpe?g|webp|woff2?)$ {`,
      `${indent}    proxy_pass http://127.0.0.1:${backendPort};`,
      `${indent}    add_header Cache-Control "public, max-age=604800";`,
      `${indent}    expires 7d;`,
      `${indent}}`,
    );
  };

  const server = (port, tls) => {
    out.push('');
    out.push('server {');
    if (tls) {
      out.push(
        `    listen ${port} ssl;`,
        `    listen [::]:${port} ssl;`,
        `    server_name ${host};`,
        `    ssl_certificate     ${tls[0]};`,
        `    ssl_certificate_key ${tls[1]};`,
        '    ssl_protocols TLSv1.2 TLSv1.3;',
        '    ssl_prefer_server_ciphers off;',
      );
    } else {
      out.push(
        `    listen ${port};`,
        `    listen [::]:${port};`,
        `    server_name ${host};`,
      );
    }
    out.push('    client_max_body_size 16m;');
    if (cloudflare) {
      for (const r of CF_V4) out.push(`    set_real_ip_from ${r};`);
      for (const r of CF_V6) out.push(`    set_real_ip_from ${r};`);
      out.push(`    real_ip_header ${o.realIpHeader};`);
    }
    out.push(...domainSecurityHeaders(hsts));
    proxyLocation('    ');
    out.push('}');
  };

  if (!cdnOn) {
    out.push(
      '',
      'server {',
      '    listen 80;',
      '    listen [::]:80;',
      `    server_name ${host};`,
      '    location /.well-known/acme-challenge/ { root /var/www/certbot; }',
      `    location / { return 301 https://${host}$request_uri; }`,
      '}',
    );
    const [cert, key] = certPaths(host, which, o.cdn);
    server(443, [cert, key]);
    return;
  }

  if (o.sslMode === 'flexible') {
    server(o.cfHttpPort, null);
  } else {
    const [cert, key] = certPaths(host, which, o.cdn);
    server(o.cfHttpsPort, [cert, key]);
    let portSuffix = '';
    if (o.cfHttpsPort !== 443) portSuffix = `:${o.cfHttpsPort}`;
    out.push(
      '',
      'server {',
      `    listen ${o.cfHttpPort};`,
      `    listen [::]:${o.cfHttpPort};`,
      `    server_name ${host};`,
      '    location /.well-known/acme-challenge/ { root /var/www/certbot; }',
      `    location / { return 301 https://${host}${portSuffix}$request_uri; }`,
      '}',
    );
  }
}

// buildNginx 生成完整 Nginx 站点配置。
export function buildNginx(s, backendPort) {
  const out = [
    '# 由博客管理面板生成 —— 不要手工编辑（下次「应用更改」会整体覆盖）',
    `# 生成时间：unix:${Math.floor(Date.now() / 1000)}`,
    '',
  ];
  const user = {
    cdn: s.cdn, cdnName: s.cdnName, sslMode: s.sslMode,
    cfHttpPort: s.cfHttpPort, cfHttpsPort: s.cfHttpsPort,
    realIpHeader: s.realIpHeader, cfOnly: s.cfOnly,
  };
  renderEndpoint(out, s.userHost, 'user', user, backendPort);
  if (s.adminHost !== '') {
    let admin = user;
    if (s.adminOrigin) admin = s.adminOrigin;
    renderEndpoint(out, s.adminHost, 'admin', admin, backendPort);
  }
  return out.join('\n') + '\n';
}

// ---------- 状态目录 / 助手 ----------

function domainStateDir() {
  const v = (process.env.DOMAIN_DIR || '').trim();
  if (v !== '') return v;
  const parent = path.dirname(path.normalize(APP.cfg.uploadDir));
  if (parent === '' || parent === '.' || parent === path.sep) return '/var/lib/blog';
  return parent;
}

export function domainHelperPath() {
  const v = (process.env.DOMAIN_HELPER || '').trim();
  return v !== '' ? v : '/usr/local/bin/blog-domain-apply';
}

// runDomainHelper sudo -n 调用助手 → {result, exitOK, stderr} 或抛硬错误。
function runDomainHelper(helper, requestPath, timeoutSecs) {
  return new Promise((resolve, reject) => {
    const resultPath = path.join(path.dirname(requestPath), 'domain-result.json');
    try { fs.unlinkSync(resultPath); } catch { /* noop */ }
    execFile('sudo', ['-n', helper, requestPath], {
      timeout: timeoutSecs * 1000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 << 20,
    }, (err, stdout, stderr) => {
      const stderrStr = String(stderr || '');
      if (err && err.killed) {
        reject(internalErr('域名应用助手超时（60s），未确认配置是否生效'));
        return;
      }
      const exitOK = !err;
      if (err && typeof err.code !== 'number') {
        // 进程没起来（sudo 不可用等）
        reject(internalErr(`无法调用 sudo ${helper}：${err.message}`));
        return;
      }
      let data;
      try {
        data = fs.readFileSync(resultPath, 'utf8');
      } catch {
        resolve({ result: null, exitOK, stderr: stderrStr });
        return;
      }
      let result;
      try {
        result = JSON.parse(data);
      } catch (e) {
        reject(internalErr(`域名助手结果不是合法 JSON：${e.message}`));
        return;
      }
      resolve({ result, exitOK, stderr: stderrStr });
    });
  });
}

// ---------- 端点 ----------

export function domainGet(ctx) {
  let ds = defaultDomainSettings();
  const raw = getMeta('domain_config');
  if (raw !== null && raw !== '') ds = domainFromJSON(raw);
  let result = null;
  try {
    const data = fs.readFileSync(path.join(domainStateDir(), 'domain-result.json'), 'utf8');
    result = JSON.parse(data);
  } catch { /* 无结果文件 */ }
  writeJSON(ctx.res, 200, { settings: ds, result, helper: domainHelperPath() });
}

export async function domainPut(ctx) {
  const input = await readJSONBody(ctx.req);
  const backendPort = bindPort(APP.cfg.bind);
  const { settings: norm, warnings } = normalizeDomain(input, backendPort);
  upsertMeta('domain_config', JSON.stringify(norm));
  writeJSON(ctx.res, 200, { ok: true, settings: norm, warnings });
}

export async function domainPreview(ctx) {
  const input = await readJSONBody(ctx.req);
  const backendPort = bindPort(APP.cfg.bind);
  const { settings: norm, warnings } = normalizeDomain(input, backendPort);
  const nginx = buildNginx(norm, backendPort);
  writeJSON(ctx.res, 200, { ok: true, nginx, warnings });
}

export async function domainApply(ctx) {
  const input = await readJSONBody(ctx.req);
  const backendPort = bindPort(APP.cfg.bind);
  const inputSettings = input.settings || {};
  const certs = input.certs && typeof input.certs === 'object' ? input.certs : {};
  const { settings: norm, warnings } = normalizeDomain(inputSettings, backendPort);

  const stateDir = domainStateDir();
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o755 });
  } catch (e) {
    throw internalErr(e.message);
  }
  const staged = [];
  for (const which of Object.keys(certs)) {
    if (which !== 'user' && which !== 'admin') throw badReq(`未知证书入口：${which}`);
    const pair = certs[which] || {};
    const pem = String(pair.certPem || '').trim();
    const key = String(pair.keyPem || '').trim();
    if (!pem.includes('BEGIN CERTIFICATE')) throw badReq(`${which} 证书不是有效的 PEM`);
    if (!key.includes('PRIVATE KEY')) throw badReq(`${which} 私钥不是有效的 PEM`);
    const pemPath = path.join(stateDir, `cert-request-${which}.pem`);
    const keyPath = path.join(stateDir, `cert-request-${which}.key`);
    try {
      writePrivate(pemPath, pem + '\n', 0o600);
      writePrivate(keyPath, key + '\n', 0o600);
    } catch (e) {
      throw internalErr(e.message);
    }
    staged.push(which);
  }

  const certState = (which) => {
    if (staged.includes(which)) return true;
    if (fileExists(path.join(stateDir, 'certs', `${which}.pem`))) return true;
    if (fileExists('/etc/ssl/blog/origin.pem')) return true;
    const host = which === 'admin' ? norm.adminHost : norm.userHost;
    if (host === '') return false;
    return fileExists(`/etc/letsencrypt/live/${host}/fullchain.pem`);
  };

  const nginx = buildNginx(norm, backendPort);
  const requestID = String(Date.now());
  const request = {
    id: requestID,
    settings: norm,
    nginx,
    hosts: {
      user: String(inputSettings.userHost || ''),
      admin: String(inputSettings.adminHost || ''),
    },
    staged,
    certChecks: { user: certState('user'), admin: certState('admin') },
    warnings,
  };
  const requestPath = path.join(stateDir, 'domain-request.json');
  try {
    writePrivate(requestPath, JSON.stringify(request, null, '  '), 0o600);
  } catch (e) {
    throw internalErr(e.message);
  }

  const helper = domainHelperPath();
  if (!fileExists(helper)) {
    throw internalErr(`未安装域名应用助手 ${helper}（请重新运行 deploy/install.sh 后再试）`);
  }
  const { result, exitOK, stderr } = await runDomainHelper(helper, requestPath, 60);
  const okResult = !!(result && result.ok === true);
  if (exitOK && okResult) {
    upsertMeta('domain_config', JSON.stringify(norm));
    writeJSON(ctx.res, 200, { ok: true, result, warnings });
    return;
  }
  let errMsg = '';
  if (result && typeof result.error === 'string' && result.error !== '') {
    errMsg = result.error;
  } else {
    errMsg = [...stderr].slice(0, 400).join('');
  }
  throw internalErr(`域名应用失败（已回滚）：${errMsg}`);
}
