/**
 * 抽屉 / 侧栏的「个人资料」块：头像 + 名字 + 简介 + 文章/标签/分类统计。
 *
 * - /api/health 带回 profile（name/bio/avatar_url）；名字/简介为空时回落：
 *   名字 = 站点名（或「我的博客」），简介 = 默认占位，头像 = 首字渐变圆。
 * - 统计：有后端 → GET /api/stats；纯静态 DEMO → 从内置演示数据估算。
 */

import { api } from './api.js';
import { DEMO_POSTS } from './demo-data.js';

const DEFAULT_BIO = '这个博主很懒，什么都没写';

/** 从 health 提取资料（含缺省回落）；health 为 null 时尝试读 DEMO 本地保存的设置 */
export function profileFrom(health) {
  let p = health && health.profile && typeof health.profile === 'object' ? health.profile : null;
  if (!p && !health) {
    try {
      const saved = JSON.parse(localStorage.getItem('blog-demo-settings-v1') || 'null');
      if (saved) {
        p = {
          name: saved.profile_name,
          bio: saved.profile_bio,
          avatar_url: saved.profile_avatar_url,
        };
      }
    } catch { /* 忽略 */ }
  }
  const siteName = (health && health.site_name) || '我的博客';
  return {
    name: ((p && p.name) || '').trim() || siteName,
    bio: ((p && p.bio) || '').trim() || DEFAULT_BIO,
    avatar: ((p && p.avatar_url) || '').trim(),
  };
}

/** 渲染头像：有图用图（加载失败回落首字）；无图用首字 */
export function renderAvatarInto(el, profile) {
  if (!el) return;
  const letter = (profile.name.trim().charAt(0) || '博').toUpperCase();
  el.classList.remove('is-img', 'is-letter');
  el.textContent = '';
  if (profile.avatar) {
    const img = document.createElement('img');
    img.src = profile.avatar;
    img.alt = profile.name;
    img.className = 'profile-avatar-img';
    img.loading = 'eager';
    img.onerror = () => {
      el.classList.remove('is-img');
      el.classList.add('is-letter');
      el.textContent = letter;
    };
    el.classList.add('is-img');
    el.appendChild(img);
  } else {
    el.classList.add('is-letter');
    el.textContent = letter;
  }
}

function demoStats() {
  const posts = DEMO_POSTS.length;
  const tags = new Set(DEMO_POSTS.flatMap((p) => p.tags || [])).size;
  const categories = new Set(DEMO_POSTS.map((p) => p.category).filter(Boolean)).size;
  return { posts, tags, categories };
}

/** 初始化：填充 [data-profile-*] 与 [data-stat] 元素（两页通用，幂等） */
export async function initProfileUI(health) {
  const profile = profileFrom(health);
  document.querySelectorAll('[data-profile-name]').forEach((el) => { el.textContent = profile.name; });
  document.querySelectorAll('[data-profile-bio]').forEach((el) => { el.textContent = profile.bio; });
  document.querySelectorAll('[data-profile-avatar]').forEach((el) => renderAvatarInto(el, profile));

  let stats = null;
  if (health) {
    try { stats = await api('/api/stats'); } catch { stats = null; }
  }
  if (!stats || typeof stats.posts !== 'number') stats = demoStats();
  for (const key of ['posts', 'tags', 'categories']) {
    document.querySelectorAll(`[data-stat="${key}"]`).forEach((el) => { el.textContent = String(stats[key] ?? 0); });
  }
  document.querySelectorAll('#navPostCount').forEach((el) => { el.textContent = String(stats.posts); });
  document.querySelectorAll('#navTagCount').forEach((el) => { el.textContent = String(stats.tags); });
}
