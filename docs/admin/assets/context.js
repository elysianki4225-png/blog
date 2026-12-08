/**
 * 管理员面板 · 共享上下文
 *
 * 仅保留真实后端模式：健康检查、主题、事件总线与通用小工具。
 */

import { apiHealth } from '../../shared/api.js';
import { initTheme, toggleTheme, initSite } from '../../shared/ui.js';

initTheme();
export const HEALTH = await apiHealth();
if (HEALTH?.accent && window.BlogAccent) window.BlogAccent.apply(HEALTH.accent);
if (HEALTH?.site_name) initSite(undefined, HEALTH.site_name);
else initSite(undefined, undefined);
if (HEALTH?.backend) {
  const el = document.getElementById('aboutBackend');
  if (el) el.textContent = HEALTH.backend === 'go'
    ? 'Go · net/http · SQLite(WAL)'
    : 'Node.js · node:sqlite · SQLite(WAL)';
}
document.querySelectorAll('[data-theme-toggle]').forEach((btn) =>
  btn.addEventListener('click', toggleTheme));

export const $ = (id) => document.getElementById(id);
export const body = document.body;

/** 跨模块事件总线：posts → editor 打开编辑器；editor → main 刷新数据 */
export const bus = new EventTarget();

export const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

/* ================================================================
   通用小工具
   ================================================================ */
export function statusChip(post) {
  return post.published
    ? '<span class="chip chip-status published">已发布</span>'
    : '<span class="chip chip-status draft">草稿</span>';
}
export function shortDate(value) {
  if (!value) return '—';
  const d = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? escapeHtml(String(value))
    : d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
