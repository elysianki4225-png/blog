/**
 * 博客前台 · 文章卡片
 */

import { escapeHtml, formatDate, readingTime } from '../../shared/api.js';
import { likeButtonHtml } from '../../shared/likes.js';

export function cardHtml(post) {
  const href = `./post.html?slug=${encodeURIComponent(post.slug)}`;
  const tags = post.tags.slice(0, 3)
    .map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join('');
  const category = post.category
    ? `<span class="chip chip-category" title="分类">${escapeHtml(post.category)}</span>`
    : '';
  return `
    <a class="post-card reveal" href="${href}" aria-label="阅读文章：${escapeHtml(post.title)}">
      <div class="tags">${category}${tags}</div>
      <h3>${escapeHtml(post.title)}</h3>
      <p class="excerpt">${escapeHtml(post.excerpt || '（无摘要）')}</p>
      <div class="meta">
        <span>${escapeHtml(formatDate(post.published_at || post.created_at))}</span>
        <span class="dot-sep" aria-hidden="true"></span>
        <span>${escapeHtml(readingTime(post.excerpt || post.title))} 阅读</span>
        <span class="dot-sep" aria-hidden="true"></span>
        <span>${post.view_count ?? 0} 次浏览</span>
        <span class="dot-sep" aria-hidden="true"></span>
        ${likeButtonHtml(post.slug, post.like_count ?? 0)}
      </div>
    </a>`;
}
export function skeletonCards(n = 6) {
  return Array.from({ length: n }, () => '<div class="skeleton skeleton-card"></div>').join('');
}
