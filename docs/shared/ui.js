/**
 * 共享 UI 助手：主题、抽屉、Snackbar、确认对话框、Reveal 动效、站点名
 */
import { SITE } from './site.js';

/* ---------- 主题（M3 亮/暗） ---------- */
export function initTheme() {
  const saved = localStorage.getItem('blog_theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(saved || (prefersDark ? 'dark' : 'light'));
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('blog_theme', theme);
  document.querySelectorAll('[data-theme-icon]').forEach((el) => {
    el.style.display = el.dataset.themeIcon === (theme === 'dark' ? 'sun' : 'moon') ? '' : 'none';
  });
}

export function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}

/* ---------- 站点名（全站统一） ----------
 * pageTitle：当前页面标题（如文章标题），为空则只显示站点名。
 * siteName：调用方拿到的 /api/health 站点名；为空则用 site.js 里的默认值。
 */
export function initSite(pageTitle, siteName) {
  const name = (siteName && String(siteName).trim()) || SITE.name;
  document.querySelectorAll('[data-site-name]').forEach((el) => {
    el.textContent = name;
  });
  document.querySelectorAll('[data-site-tagline]').forEach((el) => {
    el.textContent = SITE.tagline;
  });
  const letter = (name.trim()[0] || 'B').toUpperCase();
  document.querySelectorAll('[data-brand-letter]').forEach((el) => {
    el.textContent = letter;
  });
  document.title = pageTitle ? `${pageTitle} · ${name}` : name;
  return name;
}

/* ---------- 移动端抽屉 ---------- */
export function bindDrawer({ toggle, drawer, scrim }) {
  const setOpen = (open) => {
    drawer.classList.toggle('open', open);
    scrim.classList.toggle('visible', open);
    toggle.setAttribute('aria-expanded', String(open));
    document.body.style.overflow = open ? 'hidden' : '';
  };
  toggle.addEventListener('click', () => setOpen(!drawer.classList.contains('open')));
  scrim.addEventListener('click', () => setOpen(false));
  drawer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-drawer]')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setOpen(false);
  });
  return { setOpen };
}

/* ---------- Snackbar ---------- */
let snackTimer = null;
export function showSnackbar(message, duration = 3200) {
  let bar = document.getElementById('snackbar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'snackbar';
    bar.className = 'snackbar';
    bar.setAttribute('role', 'status');
    document.body.appendChild(bar);
  }
  bar.textContent = message;
  bar.classList.add('show');
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => bar.classList.remove('show'), duration);
}

/* ---------- 确认对话框（返回 Promise<boolean>） ---------- */
export function confirmDialog({ title, message, confirmText = '确定', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="${escapeAttr(title)}">
        <h3>${escapeAttr(title)}</h3>
        <p>${escapeAttr(message)}</p>
        <div class="modal-actions">
          <button class="btn btn-text" data-act="cancel">取消</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-filled'}" data-act="ok">${escapeAttr(confirmText)}</button>
        </div>
      </div>`;
    const close = (result) => {
      backdrop.classList.remove('open');
      setTimeout(() => backdrop.remove(), 200);
      resolve(result);
    };
    backdrop.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'ok') close(true);
      else if (act === 'cancel' || e.target === backdrop) close(false);
    });
    document.addEventListener('keydown', function onKey(e) {
      if (e.key === 'Escape') { document.removeEventListener('keydown', onKey); close(false); }
    });
    document.body.appendChild(backdrop);
    backdrop.querySelector('[data-act="ok"]').focus();
  });
}

function escapeAttr(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/* ---------- 进场 Reveal（IntersectionObserver） ---------- */
export function revealOnScroll(root = document) {
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add('in');
        io.unobserve(entry.target);
      }
    }
  }, { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
  root.querySelectorAll('.reveal:not(.in)').forEach((el) => io.observe(el));
}
