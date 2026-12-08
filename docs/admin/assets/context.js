/**
 * 管理员面板 · 共享上下文
 *
 * 预览模式（GitHub Pages / 后端不可达）：任何密码都能登录，
 * 增删改查只在内存里进行，刷新即还原 —— 仅用于界面验收。
 */

import { apiHealth } from '../../shared/api.js';
import { initTheme, toggleTheme, initSite } from '../../shared/ui.js';
import { DEMO_POSTS } from '../../shared/demo-data.js';

initTheme();
export const HEALTH = await apiHealth();
if (HEALTH?.accent && window.BlogAccent) window.BlogAccent.apply(HEALTH.accent);
if (HEALTH?.site_name) initSite(undefined, HEALTH.site_name);
else initSite(undefined, undefined);
document.querySelectorAll('[data-theme-toggle]').forEach((btn) =>
  btn.addEventListener('click', toggleTheme));

export const DEMO = !HEALTH;
const demoBanner = document.getElementById('adminDemoBanner');
if (DEMO && demoBanner) {
  demoBanner.hidden = false;
  document.getElementById('adminDemoBannerClose')
    ?.addEventListener('click', () => { demoBanner.hidden = true; });
}

export const $ = (id) => document.getElementById(id);
export const body = document.body;

/** 跨模块事件总线：posts → editor 打开编辑器；editor → main 刷新数据 */
export const bus = new EventTarget();

/* ================================================================
   预览模式：内存数据存储
   ================================================================ */
export let demoPosts = DEMO ? DEMO_POSTS.map((p) => ({ ...p, tags: [...p.tags] })) : [];
export let demoId = 1000;
export const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

/* —— 预览模式：设置也是可玩的内存数据（localStorage 持久化，仍仅供验收） —— */
const DEMO_SETTINGS_KEY = 'blog-demo-settings-v1';
const demoSettingsDefaults = {
  site_name: '我的博客',
  accent: '#0B57D0',
  storage_mode: 'disk',
  tg_bot_token: '',
  tg_chat_id: '',
  setup_completed: false,
  socials: {
    github: { url: 'https://github.com/your-username', on: true },
    telegram: { url: 'https://t.me/your-channel', on: true },
    email: { url: 'hello@example.com', on: true },
    qq: { url: '', on: false },
  },
  profile_name: '',
  profile_bio: '',
  profile_avatar_url: '',
};
export function loadDemoSettings() {
  try {
    return { ...demoSettingsDefaults, ...(JSON.parse(localStorage.getItem(DEMO_SETTINGS_KEY)) || {}) };
  } catch {
    return { ...demoSettingsDefaults };
  }
}
export function saveDemoSettings(patch) {
  const merged = { ...loadDemoSettings(), ...patch };
  try { localStorage.setItem(DEMO_SETTINGS_KEY, JSON.stringify(merged)); } catch { /* 忽略 */ }
  return merged;
}
export const DEMO_DOMAIN_DEFAULTS = {
  settings: {
    mode: 'domain', userHost: '', adminHost: '',
    cdn: 'none', cdnName: 'Cloudflare', sslMode: 'auto',
    cfHttpPort: 80, cfHttpsPort: 443,
    realIpHeader: 'cf-connecting-ip', cfOnly: false,
    adminOrigin: null,
  },
  result: null,
};

export const demoStore = {
  listAll() {
    return [...demoPosts].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  },
  get(id) {
    return demoPosts.find((p) => p.id === Number(id)) || null;
  },
  summaryOf(p) {
    const { content_md, content_html, ...rest } = p;
    return rest;
  },
  create(input) {
    const post = {
      id: demoId++,
      slug: input.slug || `post-${Date.now()}`,
      title: input.title,
      excerpt: input.excerpt,
      content_md: input.content_md,
      content_html: input.content_md,
      tags: input.tags,
      published: !!input.published,
      view_count: 0,
      created_at: nowStr(),
      updated_at: nowStr(),
      published_at: input.published ? nowStr() : null,
    };
    demoPosts.push(post);
    return { ...demoStore.summaryOf(post), slug: post.slug };
  },
  update(id, input) {
    const p = demoPosts.find((x) => x.id === Number(id));
    if (!p) return null;
    const wasPublished = p.published;
    Object.assign(p, {
      slug: input.slug || p.slug,
      title: input.title,
      excerpt: input.excerpt,
      content_md: input.content_md,
      content_html: input.content_md,
      tags: input.tags,
      published: !!input.published,
      updated_at: nowStr(),
      published_at: !wasPublished && input.published ? nowStr() : p.published_at,
    });
    return { ...demoStore.summaryOf(p), slug: p.slug };
  },
  remove(id) {
    const before = demoPosts.length;
    demoPosts = demoPosts.filter((x) => x.id !== Number(id));
    return demoPosts.length < before;
  },
  togglePublish(id) {
    const p = demoPosts.find((x) => x.id === Number(id));
    if (!p) return null;
    p.published = !p.published;
    p.updated_at = nowStr();
    if (p.published && !p.published_at) p.published_at = nowStr();
    return p.published;
  },
  stats() {
    const published = demoPosts.filter((p) => p.published).length;
    const views = demoPosts.reduce((sum, p) => sum + (p.view_count || 0), 0);
    const likes = demoPosts.reduce((sum, p) => sum + (p.like_count || 0), 0);
    const tags = new Set(demoPosts.flatMap((p) => p.tags)).size;
    return {
      total_posts: demoPosts.length,
      published,
      drafts: demoPosts.length - published,
      total_views: views,
      total_likes: likes,
      tag_count: tags,
      recent: demoStore.listAll().slice(0, 5).map(demoStore.summaryOf),
    };
  },
};

/* ================================================================
   通用小工具
   ================================================================ */
export function statusChip(post) {
  return post.published
    ? '<span class="chip chip-status published">已发布</span>'
    : '<span class="chip chip-status draft">草稿</span>';
}
export function shortDate(value) {
  if (!value) return '—';
  const d = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? escapeHtml(String(value))
    : d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

export function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
