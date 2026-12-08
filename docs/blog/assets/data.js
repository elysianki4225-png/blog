/**
 * 博客前台 · 数据层（后端 /api 优先，GitHub Pages / 后端不可达时回落演示数据）
 */

import { api } from '../../shared/api.js';
import { DEMO_POSTS, DEMO_TAGS, DEMO_CATEGORIES, DEMO_ARCHIVE } from '../../shared/demo-data.js';
import { DEMO } from './context.js';

/* ================= 数据层：demo 回落 ================= */
const demoKey = (p) => String(p.published_at || p.created_at);
const hotScore = (p) => (p.view_count ?? 0) + (p.like_count ?? 0) * 5;
const demoSorts = {
  latest: (a, b) => demoKey(b).localeCompare(demoKey(a)) || b.id - a.id,
  oldest: (a, b) => demoKey(a).localeCompare(demoKey(b)) || a.id - b.id,
  hot: (a, b) => hotScore(b) - hotScore(a) || b.id - a.id,
};

const demoStore = {
  list({ q, tag, category, month, sort = 'latest', cursor }) {
    let posts = DEMO_POSTS.filter((x) => x.published);
    if (tag) posts = posts.filter((x) => x.tags.includes(tag));
    if (category) posts = posts.filter((x) => x.category_slug === category || x.category === category);
    if (month) posts = posts.filter((x) => String(x.published_at || '').startsWith(month));
    if (q) {
      const needle = q.toLowerCase();
      posts = posts.filter((x) =>
        [x.title, x.excerpt, x.content_md].join('\n').toLowerCase().includes(needle));
    }
    posts = [...posts].sort(demoSorts[sort] || demoSorts.latest);
    const perPage = 9;
    const start = cursor ? Number(atob(cursor)) || 0 : 0;
    const slice = posts.slice(start, start + perPage);
    const nextCursor = start + perPage < posts.length ? btoa(String(start + perPage)) : null;
    return {
      posts: slice.map(({ content_md, content_html, ...rest }) => rest),
      total: posts.length,
      page: 1,
      per_page: perPage,
      next_cursor: nextCursor,
    };
  },
  post(slug) {
    const p = DEMO_POSTS.find((x) => x.slug === slug && x.published);
    return p ? { ...p } : null;
  },
  tags: () => DEMO_TAGS,
};

export async function fetchPosts({ q = '', tag = '', category = '', month = '', sort = 'latest', cursor = null } = {}) {
  if (DEMO) return demoStore.list({ q: q.trim(), tag, category, month, sort, cursor });
  const qs = new URLSearchParams();
  if (q.trim()) qs.set('q', q.trim());
  if (tag) qs.set('tag', tag);
  if (category) qs.set('category', category);
  if (month) qs.set('month', month);
  if (sort && sort !== 'latest') qs.set('sort', sort);
  if (cursor) qs.set('cursor', cursor);
  return api(`/api/posts?${qs.toString()}`);
}

export async function fetchCategories() {
  if (DEMO) return { categories: DEMO_CATEGORIES };
  return api('/api/categories');
}

export async function fetchArchive() {
  if (DEMO) return { months: DEMO_ARCHIVE };
  return api('/api/archive');
}

export async function fetchPost(slug) {
  if (DEMO) {
    const p = demoStore.post(slug);
    if (!p) { const e = new Error('not found'); e.status = 404; throw e; }
    return { ...p };
  }
  return api(`/api/posts/${encodeURIComponent(slug)}`);
}

export async function fetchTags() {
  if (DEMO) return { tags: demoStore.tags() };
  return api('/api/tags');
}