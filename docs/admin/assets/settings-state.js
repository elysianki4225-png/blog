/**
 * 管理员面板 · 设置共享状态（主题色草稿 / 存储模式 / 站点草稿）
 * settings.js 与 wizard.js 都依赖这里，避免循环引用。
 */

import { $ } from './context.js';

export const ACCENT_PRESETS = ['#0B57D0', '#0078D4', '#0F766E', '#15803D', '#B45309', '#C2410C', '#B91C1C', '#BE185D', '#33415C', '#2F3E46'];
const normalizeHex = (v) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(v).trim());
  return m ? '#' + m[1].toUpperCase() : null;
};
export let accentDraft = '#0B57D0';
export let siteDraft = { site_name: '我的博客', storage_mode: 'disk', tg_bot_token_set: false, tg_chat_id: '' };

export function syncSwatches(container, hex) {
  if (!container) return;
  container.querySelectorAll('[data-accent]').forEach((btn) => {
    btn.setAttribute('aria-checked', String(btn.dataset.accent.toUpperCase() === hex.toUpperCase()));
  });
}
export function renderSwatches(container, onPick) {
  if (!container) return;
  container.innerHTML = ACCENT_PRESETS.map((hex) =>
    `<button type="button" class="accent-swatch" role="radio" aria-checked="false" data-accent="${hex}" style="background:${hex}" aria-label="主题色 ${hex}"></button>`).join('');
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-accent]');
    if (btn) onPick(btn.dataset.accent);
  });
}
export function applyAccentEverywhere(hex) {
  if (window.BlogAccent) window.BlogAccent.apply(hex);
}
export function setAccentDraft(hex, { applyLive = true } = {}) {
  const norm = normalizeHex(hex) || accentDraft;
  accentDraft = norm;
  const upper = norm.toUpperCase();
  for (const id of ['accentHex', 'wizAccentHex']) { const el = $(id); if (el) el.value = upper; }
  for (const id of ['accentCustom', 'wizAccentCustom']) { const el = $(id); if (el) el.value = norm.toLowerCase(); }
  $('accentPill').textContent = upper;
  $('wizSummaryHex').textContent = upper;
  $('wizSummaryDot').style.background = upper;
  syncSwatches($('accentSwatches'), norm);
  syncSwatches($('wizAccentSwatches'), norm);
  if (applyLive) applyAccentEverywhere(norm);
}

export function setStoragePill(mode) {
  const label = mode === 'telegram' ? 'Telegram' : '磁盘';
  $('storagePill').textContent = label;
  const hint = $('storageModeHint'); if (hint) hint.textContent = label;
}
export function syncStorageFields(mode) {
  $('tgFields').hidden = mode !== 'telegram';
  $('wizTgFields').hidden = mode !== 'telegram';
}

/** settings.js 加载远端设置后整体替换 siteDraft（ES module 的 live binding 不支持外部重赋值） */
export function setSiteDraft(next) { siteDraft = next; return siteDraft; }
