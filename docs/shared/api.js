/**
 * 霓光博客 · 前端 API 客户端（ES module，无构建步骤）
 *
 * API 地址解析优先级：
 *   1. ?api=https://xxx 查询参数（会写入 localStorage，方便在 GitHub Pages 上联调真实后端）
 *   2. localStorage.nebula_api
 *   3. 同源（正式部署：Nginx 反代 /api → 127.0.0.1:8080）
 */

const params = new URLSearchParams(window.location.search);
const fromQuery = params.get('api');
if (fromQuery) {
  localStorage.setItem('nebula_api', fromQuery.replace(/\/+$/, ''));
}

export const API_BASE = (fromQuery
  ? fromQuery.replace(/\/+$/, '')
  : localStorage.getItem('nebula_api')) || '';

/** 是否曾被手动指定过 API（用于调试提示） */
export const API_OVERRIDDEN = API_BASE !== '';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * 通用请求。网络错误（后端连不上 / GitHub Pages 静态托管）会抛 TypeError，
 * 业务错误（4xx/5xx）抛 ApiError。调用方据此决定是否回落到演示数据。
 */
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(API_BASE + path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    throw new ApiError(res.status, (data && data.error) || `请求失败（${res.status}）`);
  }
  return data;
}

/** 探测后端是否可用（用于决定演示模式） */
export async function apiAvailable() {
  try {
    await api('/api/health');
    return true;
  } catch {
    return false;
  }
}

/** 格式化 ISO 日期为 “2026年12月7日” */
export function formatDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T') + (String(value).includes('Z') ? '' : 'Z'));
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(d);
}

/** 估算阅读时长（按中文字符 + 英文单词） */
export function readingTime(text) {
  if (!text) return '1 分钟';
  const cjk = (text.match(/[一-鿿]/g) || []).length;
  const words = (text.match(/[A-Za-z0-9_]+/g) || []).length;
  const minutes = Math.max(1, Math.round(cjk / 400 + words / 220));
  return `${minutes} 分钟`;
}

/** HTML 转义（用于把用户输入安全地插进模板字符串） */
export function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** slug → 渐变封面的配色序号 */
export function coverHue(seed) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}
