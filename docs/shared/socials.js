/**
 * 页脚 / 关于页的社交链接：GitHub / Telegram / 邮箱 / QQ
 * 由 /api/health 带回（管理员在「设置 → 社交链接」里开关 + 填地址）；
 * 关闭或留空的就不渲染；href 只允许 http(s)/mailto/tencent/tg 协议。
 */

import { escapeHtml } from './api.js';

const ICONS = {
  github: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.111.82-.261.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12z"/></svg>',
  telegram: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.944 0A12 12 0 000 12a12 12 0 0012 12 12 12 0 0012-12A12 12 0 0012 0a12 12 0 00-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 01.171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-5.75.004-.223-.086-.38-.313-.515-.236-.137-.552-.072-.82.083-.338.194-1.84 1.171-5.16 3.4-.487.334-.933.5-1.335.492-.438-.01-1.28-.248-1.906-.452-.77-.25-1.38-.385-1.327-.813.028-.221.265-.448.728-.68 2.85-1.24 4.755-2.06 5.71-2.453 2.715-1.126 3.28-1.32 3.643-1.332z"/></svg>',
  email: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/></svg>',
  qq: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.003 1c-3.145 0-5.508 2.79-5.5 6.774 0 .662.028 1.36.09 2.02-.49 1.19-1.078 2.512-1.331 3.416-.122.425.062.7.4.704.33.005.854-.2 1.5-.73.02.06.04.125.06.19-.19.62-.52 1.43-.5 1.95.014.394.38.554.85.612.6.075 1.34.03 2.03-.21 1.33 1.13 2.4 1.77 3.4 1.77 1 0 2.07-.64 3.4-1.77.69.24 1.43.284 2.03.21.47-.06.836-.22.85-.613.02-.52-.31-1.33-.5-1.95.02-.065.04-.13.06-.19.646.53 1.17.735 1.5.73.338-.005.52-.28.4-.704-.253-.904-.842-2.226-1.333-3.415.063-.66.09-1.358.09-2.02C17.51 3.79 15.148 1 12.003 1z"/></svg>',
};

const LABELS = { github: 'GitHub', telegram: 'Telegram', email: '邮箱', qq: 'QQ' };

/** 演示（DEMO）模式下的默认值：github/telegram/email 演示开，QQ 空置 */
const DEMO_SOCIALS = {
  github: { url: 'https://github.com/your-username', on: true },
  telegram: { url: 'https://t.me/your-channel', on: true },
  email: { url: 'hello@example.com', on: true },
  qq: { url: '', on: false },
};

/** 清洗 href：只允许白名单协议；裸邮箱补 mailto: */
export function safeSocialHref(raw, key) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (key === 'email' && !v.includes('://') && v.includes('@')) {
    return `mailto:${v}`;
  }
  if (/^(https?|mailto|tencent|tg):\/\//i.test(v) || /^mailto:/i.test(v)) return v;
  return null;
}

/** 从 /api/health 的 socials 字段提取可渲染的链接列表 */
export function activeSocials(socials) {
  const source = socials && typeof socials === 'object' ? socials : DEMO_SOCIALS;
  const out = [];
  for (const key of ['github', 'telegram', 'email', 'qq']) {
    const item = source[key];
    if (!item || !item.on) continue;
    const href = safeSocialHref(item.url, key);
    if (href) out.push({ key, href, label: LABELS[key], icon: ICONS[key] });
  }
  return out;
}

/** 渲染到容器（清空重渲染）；全关时整个容器 display:none */
export function renderSocials(container, socials, { className = 'social-btn' } = {}) {
  if (!container) return;
  const items = activeSocials(socials);
  container.innerHTML = items.map(({ key, href, label, icon }) => `
    <a class="${className}" href="${escapeHtml(href)}" ${href.startsWith('http') ? 'target="_blank" rel="noopener noreferrer"' : ''} aria-label="${label}" title="${label}" data-social="${key}">${icon}</a>
  `).join('');
  container.hidden = items.length === 0;
}
