/**
 * 共享 UI 助手：主题、抽屉、Snackbar、确认对话框、Reveal 动效、站点名
 */
import { SITE } from './site.js';

/* ---------- 主题（M3 亮/暗，参考 Java 仓库的切换动画） ----------
 * 优先 View Transitions：从主题按钮位置以圆形 clip-path 展开新主题快照；
 * 不支持时退化为目标组件上的颜色过渡（.theme-animating）。
 * 用户偏好 reduced-motion 时直接即时切换。
 */
export function initTheme() {
  const saved = localStorage.getItem('blog_theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(saved || (prefersDark ? 'dark' : 'light'));
}

let themeAnimTimer = null;
let activeTransition = null;

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('blog_theme', theme);
  document.querySelectorAll('[data-theme-icon]').forEach((el) => {
    el.style.display = el.dataset.themeIcon === (theme === 'dark' ? 'sun' : 'moon') ? '' : 'none';
  });
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#111318' : '#F9F9FF');
}

export function toggleTheme(event) {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  const root = document.documentElement;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  clearTimeout(themeAnimTimer);

  // 图标按钮的中心作为圆形揭示的圆心；拿不到坐标时退回视口中心
  const btn = event?.target?.closest?.('[data-theme-toggle]') || null;
  const rect = btn?.getBoundingClientRect();
  const x = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
  const y = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
  const radius = Math.ceil(Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y)));
  const originX = String(Math.round(x)) + 'px';
  const originY = String(Math.round(y)) + 'px';

  const clearReveal = () => {
    root.classList.remove('theme-reveal');
    root.style.removeProperty('--theme-origin-x');
    root.style.removeProperty('--theme-origin-y');
    root.style.removeProperty('--theme-radius');
  };

  if (!reduceMotion && typeof document.startViewTransition === 'function') {
    root.style.setProperty('--theme-origin-x', originX);
    root.style.setProperty('--theme-origin-y', originY);
    root.style.setProperty('--theme-radius', radius + 'px');
    root.classList.add('theme-reveal');
    if (activeTransition) { try { activeTransition.skipTransition(); } catch { /* 快速连点 */ } }
    try {
      const transition = document.startViewTransition(() => applyTheme(next));
      activeTransition = transition;
      const done = () => {
        if (activeTransition !== transition) return;
        activeTransition = null;
        clearReveal();
      };
      transition.finished.then(done, done);
      return;
    } catch {
      clearReveal(); /* 落到下面的颜色过渡回退 */ }
  }

  if (!reduceMotion) {
    root.classList.add('theme-animating');
    applyTheme(next);
    themeAnimTimer = setTimeout(() => root.classList.remove('theme-animating'), 480);
    return;
  }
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
