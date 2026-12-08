// 运行时配置：全部来自环境变量（与 Go config.go 逐项一致）。
import path from 'node:path';

const DEFAULT_ACCENT = '#0b57d0';

function getenv(key, def) {
  const v = process.env[key];
  return v !== undefined && v !== '' ? v : def;
}

function getenvBool(key, def) {
  const v = getenv(key, '').trim().toLowerCase();
  if (v === '') return def;
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

function isHexColor(v) {
  return /^#[0-9a-fA-F]{6}$/.test(v);
}

export function fromEnv() {
  let bind = getenv('BIND', '127.0.0.1:8080');
  if (!/^[^:]+:\d+$/.test(bind)) bind = '127.0.0.1:8080';

  let databaseURL = getenv('DATABASE_URL', 'sqlite:blog.db');
  const staticDir = getenv('STATIC_DIR', 'docs');
  const publicBaseURL = getenv('PUBLIC_BASE_URL', 'http://localhost:8080').replace(/\/+$/, '');
  let siteName = getenv('SITE_NAME', '').trim();
  if (siteName === '') siteName = '我的博客';

  let siteAccent = getenv('ACCENT', '').trim().toLowerCase();
  if (!isHexColor(siteAccent)) siteAccent = DEFAULT_ACCENT;

  const ftsEnabled = getenvBool('FTS_ENABLED', true);
  let uploadDir = getenv('UPLOAD_DIR', '').trim();
  if (uploadDir === '') uploadDir = 'data/uploads';
  const cookieSecure = getenvBool('COOKIE_SECURE', false);
  const adminPassword = getenv('ADMIN_PASSWORD', '').trim();
  const resetAdminPassword = getenv('RESET_ADMIN_PASSWORD', '').trim();

  let tgNetwork = getenv('BLOG_TG_NETWORK', '').trim().toLowerCase();
  if (!['cn', 'intl', 'unknown'].includes(tgNetwork)) tgNetwork = 'unknown';
  let tgDirect = getenv('BLOG_TG_DIRECT', '').trim().toLowerCase();
  if (!['ok', 'fail', 'unknown'].includes(tgDirect)) tgDirect = 'unknown';

  const [host, portStr] = splitHostPort(bind);
  return {
    bind, host, port: Number(portStr),
    databaseURL, staticDir, publicBaseURL, siteName, siteAccent,
    cookieSecure, uploadDir, ftsEnabled, adminPassword, resetAdminPassword,
    tgNetwork, tgDirect,
  };
}

// splitHostPort 已在 fromEnv 校验过格式。
function splitHostPort(bind) {
  const i = bind.lastIndexOf(':');
  return [bind.slice(0, i), bind.slice(i + 1)];
}

// databaseFile 解析 sqlite:DSN → 文件路径（:memory: 与相对路径原样）。
export function databaseFile(cfg) {
  let dsn = cfg.databaseURL;
  if (dsn.startsWith('sqlite:')) dsn = dsn.slice('sqlite:'.length);
  return dsn;
}

// defaultSecretPath 与 Go crypto.DefaultSecretPath 一致：SECRET_FILE 或 <upload_dir>/../secret.key。
export function defaultSecretPath(uploadDir) {
  const v = getenv('SECRET_FILE', '').trim();
  if (v !== '') return v;
  const parent = path.dirname(path.normalize(uploadDir));
  if (parent === '' || parent === '.' || parent === path.sep) return 'secret.key';
  return path.join(parent, 'secret.key');
}

// isHexColorFor 校验外部传入色值（settings 用）。
export { isHexColor };
