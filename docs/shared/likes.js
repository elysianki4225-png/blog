/**
 * 点赞（匿名）：服务端强一致计数，本地只缓存展示状态。
 *
 * 用法：
 *   import { initLikeButtons } from '../../shared/likes.js';
 *   initLikeButtons({ demo: false, demoPosts: [] });
 * 页面内按钮形如：<button class="like-btn" data-like-slug="my-post" data-like-count="12" aria-pressed="false">…</button>
 */

import { api, ApiError } from './api.js';
import { getFingerprint } from './fingerprint.js';

const demoKey = 'blog_demo_likes';
const demoLikedKey = 'blog_demo_liked';

/** 不依赖 CSS.escape：遍历匹配 slug 的点赞按钮（页面上数量很少） */
function findLikeButton(slug) {
  for (const el of document.querySelectorAll('[data-like-slug]')) {
    if (el.dataset.likeSlug === slug) return el;
  }
  return null;
}

function readDemoState() {
  try {
    return {
      counts: JSON.parse(localStorage.getItem(demoKey) || '{}'),
      liked: new Set(JSON.parse(localStorage.getItem(demoLikedKey) || '[]')),
    };
  } catch {
    return { counts: {}, liked: new Set() };
  }
}
function writeDemoState({ counts, liked }) {
  try {
    localStorage.setItem(demoKey, JSON.stringify(counts));
    localStorage.setItem(demoLikedKey, JSON.stringify([...liked]));
  } catch { /* 忽略 */ }
}

function renderButton(btn, count, liked) {
  btn.classList.toggle('liked', liked);
  btn.setAttribute('aria-pressed', liked ? 'true' : 'false');
  const num = btn.querySelector('[data-like-num]');
  if (num) num.textContent = String(count);
}

async function fetchState(slug, demo) {
  if (demo) {
    const { counts, liked } = readDemoState();
    return { count: counts[slug] ?? Number(findLikeButton(slug)?.dataset.likeCount || 0), liked: liked.has(slug) };
  }
  const fp = getFingerprint();
  return api(`/api/posts/${encodeURIComponent(slug)}/like?fp=${encodeURIComponent(fp)}`);
}

export async function toggleLike(slug, demo = false) {
  if (demo) {
    const state = readDemoState();
    const liked = state.liked.has(slug);
    const base = state.counts[slug] ?? Number(findLikeButton(slug)?.dataset.likeCount || 0);
    const next = Math.max(0, base + (liked ? -1 : 1));
    state.counts[slug] = next;
    if (liked) state.liked.delete(slug); else state.liked.add(slug);
    writeDemoState(state);
    return { count: next, liked: !liked };
  }
  return api(`/api/posts/${encodeURIComponent(slug)}/like`, {
    method: 'POST',
    body: { fingerprint: getFingerprint() },
  });
}

/**
 * 绑定页面内所有 [data-like-slug] 按钮（事件委托，适用于动态注入的卡片）。
 * @param {{ demo?: boolean }} options
 */
export function initLikeButtons({ demo = false } = {}) {
  // 首屏：批量回显
  const buttons = () => [...document.querySelectorAll('[data-like-slug]')];
  const seen = new Set();
  const hydrate = async () => {
    for (const btn of buttons()) {
      const slug = btn.dataset.likeSlug;
      if (!slug || seen.has(btn)) continue;
      seen.add(btn);
      try {
        const state = await fetchState(slug, demo);
        btn.dataset.likeCount = String(state.count);
        renderButton(btn, state.count, state.liked);
      } catch (err) {
        if (!(err instanceof ApiError)) console.warn('点赞状态读取失败', err);
      }
    }
  };

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-like-slug]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const slug = btn.dataset.likeSlug;
    if (!slug || btn.disabled) return;
    btn.disabled = true;
    try {
      const next = await toggleLike(slug, demo);
      btn.dataset.likeCount = String(next.count);
      renderButton(btn, next.count, next.liked);
      btn.classList.remove('like-pop');
      // 重新触发动画
      void btn.offsetWidth;
      btn.classList.add('like-pop');
    } catch (err) {
      const msg = err instanceof ApiError && err.status === 429 ? '点得太勤了，请稍后再试' : '点赞失败，请稍后重试';
      console.warn(msg, err);
      const tip = document.createElement('span');
      tip.className = 'like-tip';
      tip.textContent = msg;
      btn.appendChild(tip);
      setTimeout(() => tip.remove(), 2200);
    } finally {
      btn.disabled = false;
    }
  });

  hydrate();
  return { hydrate };
}

/** 生成一个爱心按钮的 HTML（卡片/详情复用） */
export function likeButtonHtml(slug, count = 0, { big = false } = {}) {
  return `<button class="like-btn${big ? ' like-btn-lg' : ''}" type="button" data-like-slug="${String(slug).replaceAll('"', '&quot;')}" data-like-count="${Number(count) || 0}" aria-pressed="false" aria-label="点赞">
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21s-7.5-4.7-10-9.3C.5 8.4 3 5 6.6 5c2.3 0 3.9 1.3 5.4 3.2C13.5 6.3 15.1 5 17.4 5 21 5 23.5 8.4 22 11.7 19.5 16.3 12 21 12 21z"/></svg>
    <span data-like-num>${Number(count) || 0}</span>
  </button>`;
}
