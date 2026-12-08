/**
 * 博客前台 · 数据层（全部走 /api，后端不可达时由 api() 抛错提示）
 */

import { api } from '../../shared/api.js';

export async function fetchPosts({ q = '', tag = '', category = '', month = '', sort = 'latest', cursor = null } = {}) {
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
  return api('/api/categories');
}

export async function fetchArchive() {
  return api('/api/archive');
}

export async function fetchPost(slug) {
  return api(`/api/posts/${encodeURIComponent(slug)}`);
}

export async function fetchTags() {
  return api('/api/tags');
}
