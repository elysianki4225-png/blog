/**
 * 浏览器指纹（用于点赞去重，非追踪用途；只发送哈希前缀参与去重判定）
 *
 * 组成：UA + 语言 + 时区 + 屏幕 + 硬件并发 + 平台 + canvas 探针 → cyrb53 哈希 → 32 位 hex。
 * 每次访问稳定；用户清缓存后变化——此时服务端靠 IP（30 天内）兜底同一人。
 */

function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function canvasProbe() {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 220;
    canvas.height = 40;
    const ctx = canvas.getContext('2d');
    if (!ctx) return 'no-canvas';
    ctx.textBaseline = 'top';
    ctx.font = '16px "Noto Serif SC", serif';
    ctx.fillStyle = '#0B57D0';
    ctx.fillRect(0, 0, 40, 18);
    ctx.fillStyle = '#1f1f1f';
    ctx.fillText('blog·指纹·42', 2, 4);
    ctx.globalAlpha = 0.7;
    ctx.fillStyle = '#D97706';
    ctx.fillText('blog·指纹·42', 90, 4);
    return cyrb53(canvas.toDataURL());
  } catch {
    return 'canvas-blocked';
  }
}

export function getFingerprint() {
  try {
    const cached = localStorage.getItem('blog_fp');
    if (cached && /^[0-9a-f]{16,}$/.test(cached)) return cached;
  } catch { /* 隐私模式无 localStorage 也继续算 */ }

  const nav = window.navigator || {};
  const scr = window.screen || {};
  const parts = [
    nav.userAgent || '',
    nav.language || '',
    String(new Date().getTimezoneOffset()),
    `${scr.width || 0}x${scr.height || 0}x${scr.colorDepth || 0}`,
    String(nav.hardwareConcurrency || 0),
    nav.platform || '',
    String(scr.pixelDepth || 0),
    canvasProbe(),
  ].join('|');
  const fp = cyrb53(parts) + cyrb53(parts, 0x9e3779b9);
  try { localStorage.setItem('blog_fp', fp); } catch { /* 忽略 */ }
  return fp;
}
