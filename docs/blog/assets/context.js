/**
 * 博客前台 · 共享上下文（主题 / 后端探测 / DEMO 回落 / 通用 UI）
 */

import { apiHealth } from '../../shared/api.js';
import { initTheme, toggleTheme, bindDrawer, initSite } from '../../shared/ui.js';
import { renderSocials } from '../../shared/socials.js';
import { initProfileUI } from '../../shared/profile.js';

/* ================= 通用初始化 ================= */
initTheme();
export const HEALTH = await apiHealth();
initSite(undefined, HEALTH?.site_name);
initProfileUI(HEALTH);
document.querySelectorAll('[data-socials]').forEach((el) =>
  renderSocials(el, HEALTH?.socials, { className: 'social-btn' }));
document.querySelectorAll('[data-theme-toggle]').forEach((btn) =>
  btn.addEventListener('click', toggleTheme));
document.querySelectorAll('#footerYear').forEach((el) => {
  el.textContent = String(new Date().getFullYear());
});

const menuToggle = document.getElementById('menuToggle');
if (menuToggle) {
  bindDrawer({
    toggle: menuToggle,
    drawer: document.getElementById('mobileDrawer'),
    scrim: document.getElementById('drawerScrim'),
  });
}

const fab = document.getElementById('backTopFab');
if (fab) {
  const onScroll = () => { fab.hidden = window.scrollY < 420; };
  window.addEventListener('scroll', onScroll, { passive: true });
  fab.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  onScroll();
}

export const page = document.body.dataset.page;

/* 后端可用性探测（上面 /api/health 已探测过，直接复用） */
export const DEMO = !HEALTH;
const demoBanner = document.getElementById('demoBanner');
if (DEMO && demoBanner) {
  demoBanner.hidden = false;
  document.getElementById('demoBannerClose')
    ?.addEventListener('click', () => { demoBanner.hidden = true; });
}