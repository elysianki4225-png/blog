/**
 * 博客前台逻辑（index.html 与 post.html 共用）
 *
 * 数据策略：
 *  - 正常部署：走同源 /api（Nginx 反代到 Rust 后端）
 *  - GitHub Pages / 后端不可达：自动回落到 shared/demo-data.js 的演示数据（预览模式）
 */

import {
  api, apiHealth, escapeHtml, formatDate, readingTime,
} from '../../shared/api.js';
import {
  initTheme, toggleTheme, bindDrawer, showSnackbar, revealOnScroll, initSite,
} from '../../shared/ui.js';
import { DEMO_POSTS, DEMO_TAGS, DEMO_CATEGORIES, DEMO_ARCHIVE } from '../../shared/demo-data.js';
import { initLikeButtons, likeButtonHtml } from '../../shared/likes.js';
import { applyPostEffects } from '../../shared/effects.js';

/* ================= 通用初始化 ================= */
initTheme();
const HEALTH = await apiHealth();
initSite(undefined, HEALTH?.site_name);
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

const page = document.body.dataset.page;

/* 后端可用性探测（上面 /api/health 已探测过，直接复用） */
const DEMO = !HEALTH;
const demoBanner = document.getElementById('demoBanner');
if (DEMO && demoBanner) {
  demoBanner.hidden = false;
  document.getElementById('demoBannerClose')
    ?.addEventListener('click', () => { demoBanner.hidden = true; });
}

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

async function fetchPosts({ q = '', tag = '', category = '', month = '', sort = 'latest', cursor = null } = {}) {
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

async function fetchCategories() {
  if (DEMO) return { categories: DEMO_CATEGORIES };
  return api('/api/categories');
}

async function fetchArchive() {
  if (DEMO) return { months: DEMO_ARCHIVE };
  return api('/api/archive');
}

async function fetchPost(slug) {
  if (DEMO) {
    const p = demoStore.post(slug);
    if (!p) { const e = new Error('not found'); e.status = 404; throw e; }
    return { ...p };
  }
  return api(`/api/posts/${encodeURIComponent(slug)}`);
}

async function fetchTags() {
  if (DEMO) return { tags: demoStore.tags() };
  return api('/api/tags');
}

/* ================= 文章卡片 ================= */
function cardHtml(post) {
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
function skeletonCards(n = 6) {
  return Array.from({ length: n }, () => '<div class="skeleton skeleton-card"></div>').join('');
}



/* ================= 首页 ================= */
if (page === 'home') {
  const grid = document.getElementById('postGrid');
  const emptyState = document.getElementById('emptyState');
  const loadMoreBtn = document.getElementById('loadMoreBtn');
  const counter = document.getElementById('postCount');
  const listMeta = document.getElementById('listMeta');
  const searchForm = document.getElementById('searchForm');
  const searchInput = document.getElementById('searchInput');
  const tagChips = document.getElementById('tagChips');
  const tagCloud = document.getElementById('tagCloud');

  const sortSwitch = document.getElementById('sortSwitch');
  const state = { q: '', tag: '', category: '', month: '', sort: 'latest', cursor: null, total: 0, loaded: 0 };

  // 从 URL 恢复过滤条件（?q= / ?tag= / ?category= / ?month= / ?sort=）
  const urlParams = new URLSearchParams(window.location.search);
  state.q = urlParams.get('q') || '';
  state.tag = urlParams.get('tag') || '';
  state.category = urlParams.get('category') || '';
  state.month = urlParams.get('month') || '';
  state.sort = ['latest', 'oldest', 'hot'].includes(urlParams.get('sort')) ? urlParams.get('sort') : 'latest';
  searchInput.value = state.q;

  function syncUrl() {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.tag) p.set('tag', state.tag);
    if (state.category) p.set('category', state.category);
    if (state.month) p.set('month', state.month);
    if (state.sort !== 'latest') p.set('sort', state.sort);
    const qs = p.toString();
    window.history.replaceState(null, '', qs ? `./index.html?${qs}` : './index.html');
  }

  async function load({ append = false } = {}) {
    if (!append) {
      grid.innerHTML = skeletonCards(6);
      emptyState.hidden = true;
      loadMoreBtn.hidden = true;
      state.cursor = null;
      state.loaded = 0;
    }
    try {
      const data = await fetchPosts({
        q: state.q, tag: state.tag, category: state.category, month: state.month,
        sort: state.sort, cursor: append ? state.cursor : null,
      });
      state.total = data.total;
      state.cursor = data.next_cursor || null;
      if (!append) {
        grid.innerHTML = '';
      }
      grid.insertAdjacentHTML('beforeend', data.posts.map(cardHtml).join(''));
      state.loaded += data.posts.length;
      counter.textContent = String(data.total);
      const navPC = document.getElementById('navPostCount');
      if (navPC) navPC.textContent = String(data.total);
      const filters = [
        state.q && `关键词「${state.q}」`,
        state.tag && `标签「${state.tag}」`,
        state.category && `分类「${categoryNameBySlug[state.category] || state.category}」`,
        state.month && `归档「${state.month}」`,
      ].filter(Boolean);
      listMeta.textContent = filters.length ? `过滤：${filters.join(' + ')}` : `共 ${data.total} 篇文章`;
      emptyState.hidden = !(data.total === 0 && !append);
      loadMoreBtn.hidden = !state.cursor;
      revealOnScroll(grid);
      likes.hydrate();
    } catch (err) {
      console.error('加载文章失败', err);
      if (!append) grid.innerHTML = '';
      showSnackbar('加载失败，请稍后重试');
    }
  }

  /* 排序切换 */
  function syncSortSwitch() {
    if (!sortSwitch) return;
    sortSwitch.querySelectorAll('[data-sort]').forEach((btn) => {
      const active = btn.dataset.sort === state.sort;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }
  sortSwitch?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sort]');
    if (!btn) return;
    const next = btn.dataset.sort;
    if (!['latest', 'oldest', 'hot'].includes(next) || next === state.sort) return;
    state.sort = next;
    syncUrl();
    syncSortSwitch();
    load();
  });

  /* 分类 & 归档（侧边栏 / 移动抽屉共用容器） */
  const categoryList = document.getElementById('categoryList');
  const archiveList = document.getElementById('archiveList');
  const categoryNameBySlug = {};
  async function renderCategories() {
    if (!categoryList) return;
    try {
      const { categories } = await fetchCategories();
      for (const c of categories) categoryNameBySlug[c.slug] = c.name;
      const all = `<button class="side-link${!state.category ? ' active' : ''}" data-category="">全部分类</button>`;
      categoryList.innerHTML = all + categories.map((c) =>
        `<button class="side-link${state.category === c.slug ? ' active' : ''}" data-category="${escapeHtml(c.slug)}" data-category-name="${escapeHtml(c.name)}">${escapeHtml(c.name)}<span class="count">${c.count}</span></button>`).join('');
    } catch (err) {
      console.warn('分类加载失败', err);
      categoryList.innerHTML = '<p class="muted small" style="padding:0 10px">分类加载失败</p>';
    }
  }
  async function renderArchive() {
    if (!archiveList) return;
    try {
      const { months } = await fetchArchive();
      archiveList.innerHTML = months.slice(0, 18).map(({ month, count }) =>
        `<button class="side-link${state.month === month ? ' active' : ''}" data-month="${escapeHtml(month)}">${escapeHtml(month)}<span class="count">${count}</span></button>`).join('') || '<p class="muted small" style="padding:0 10px">暂无归档</p>';
    } catch (err) {
      console.warn('归档加载失败', err);
      archiveList.innerHTML = '<p class="muted small" style="padding:0 10px">归档加载失败</p>';
    }
  }
  document.addEventListener('click', (e) => {
    const catBtn = e.target.closest('[data-category]');
    if (catBtn) {
      const slug = catBtn.dataset.category || '';
      state.category = slug === state.category ? '' : slug;
      syncUrl();
      renderCategories();
      load();
      return;
    }
    const monthBtn = e.target.closest('[data-month]');
    if (monthBtn) {
      state.month = monthBtn.dataset.month === state.month ? '' : monthBtn.dataset.month;
      syncUrl();
      renderArchive();
      load();
    }
  });

  /* 标签 */
  function renderTagChips(tags) {
    const chip = (label, count, tag, active) =>
      `<button class="chip${active ? ' active' : ''}" data-tag="${escapeHtml(tag)}" aria-selected="${active}">${escapeHtml(label)}${count != null ? ` · ${count}` : ''}</button>`;
    const all = chip('全部', null, '', !state.tag);
    tagChips.innerHTML = all + tags.map((t) =>
      chip(t.name, t.count, t.name, state.tag === t.name)).join('');
    if (tagCloud) {
      tagCloud.innerHTML = tags.map((t) =>
        chip(t.name, t.count, t.name, state.tag === t.name)).join('');
    }
    const navTC = document.getElementById('navTagCount');
    if (navTC) navTC.textContent = String(tags.length);
  }

  async function refreshTagChips() {
    try {
      const { tags } = await fetchTags();
      renderTagChips(tags);
    } catch (err) {
      console.warn('标签加载失败', err);
      renderTagChips([]);
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tag]');
    if (!btn) return;
    state.tag = btn.dataset.tag || '';
    syncUrl();
    refreshTagChips();
    load();
  });

  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    state.q = searchInput.value.trim();
    syncUrl();
    load();
  });
  searchInput.addEventListener('input', () => {
    if (searchInput.value === '' && state.q !== '') {
      state.q = '';
      syncUrl();
      load();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) {
      e.preventDefault();
      searchInput.focus();
    }
  });

  document.getElementById('resetFiltersBtn')?.addEventListener('click', () => {
    state.q = ''; state.tag = ''; state.category = ''; state.month = '';
    searchInput.value = '';
    syncUrl();
    refreshTagChips();
    renderCategories();
    renderArchive();
    load();
  });
  loadMoreBtn.addEventListener('click', () => load({ append: true }));

  /* 点赞（事件委托，hydrate 在每次 load 后调用） */
  const likes = initLikeButtons({ demo: DEMO });

  syncSortSwitch();
  await refreshTagChips();
  await Promise.all([renderCategories(), renderArchive()]);
  await load();
  revealOnScroll();
}

/* ================= 文章详情页 ================= */
if (page === 'post') {
  const slug = new URLSearchParams(window.location.search).get('slug');
  const article = document.getElementById('postArticle');
  const errorBox = document.getElementById('postError');

  const progressBar = document.getElementById('readingProgressBar');
  const updateProgress = () => {
    const doc = document.documentElement;
    const max = doc.scrollHeight - doc.clientHeight;
    progressBar.style.width = `${max > 0 ? (doc.scrollTop / max) * 100 : 0}%`;
  };
  document.addEventListener('scroll', updateProgress, { passive: true });

  document.getElementById('backBtn')?.addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else window.location.href = './index.html';
  });

  if (!slug) {
    errorBox.hidden = false;
  } else {
    try {
      const post = await fetchPost(slug);
      renderPost(post);
      if (!DEMO) {
        api(`/api/posts/${encodeURIComponent(slug)}/view`, { method: 'POST' }).catch(() => {});
      }
    } catch (err) {
      console.error('文章加载失败', err);
      errorBox.hidden = false;
    }
  }

  function renderPost(post) {
    initSite(post.title, HEALTH?.site_name);
    document.getElementById('postTitle').textContent = post.title;
    document.getElementById('postDate').textContent = formatDate(post.published_at || post.created_at);
    document.getElementById('postReadTime').textContent = `${readingTime(post.content_md || '')} 阅读`;
    document.getElementById('postViews').textContent = String(post.view_count ?? 0);
    document.getElementById('postTags').innerHTML = [
      post.category ? `<a class="chip chip-category" href="./index.html?category=${encodeURIComponent(post.category_slug || '')}">${escapeHtml(post.category)}</a>` : '',
      ...post.tags.map((t) => `<a class="chip" href="./index.html?tag=${encodeURIComponent(t)}">${escapeHtml(t)}</a>`),
    ].join('');

    const content = document.getElementById('postContent');
    content.innerHTML = post.content_html || '<p class="muted">（正文为空）</p>';
    enhanceCodeBlocks(content);
    buildToc(content);

    // 详情页点赞按钮：绑定 slug 后交给 initLikeButtons 回显/切换
    const likeBtn = document.getElementById('postLikeBtn');
    if (likeBtn) {
      likeBtn.dataset.likeSlug = post.slug;
      likeBtn.dataset.likeCount = String(post.like_count ?? 0);
      const num = likeBtn.querySelector('[data-like-num]');
      if (num) num.textContent = String(post.like_count ?? 0);
      likeBtn.hidden = false;
    }

    article.hidden = false;
    article.classList.add('view-enter');
    try { applyPostEffects(post); } catch (e) { console.warn('特效加载失败', e); }
    updateProgress();
    renderPostNav(slug);
    initLikeButtons({ demo: DEMO });
  }

  /* 代码块复制按钮 */
  function enhanceCodeBlocks(root) {
    root.querySelectorAll('pre').forEach((pre) => {
      const btn = document.createElement('button');
      btn.className = 'copy-code-btn';
      btn.textContent = '复制';
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(pre.innerText.replace(/\n复制$/, ''));
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = '复制'; }, 1600);
        } catch {
          showSnackbar('复制失败，请手动选择代码');
        }
      });
      pre.appendChild(btn);
    });
  }

  /* 目录：取 h2/h3 生成锚点 */
  function buildToc(root) {
    const headings = [...root.querySelectorAll('h2, h3')];
    if (headings.length < 3) return;
    const tocPanel = document.getElementById('tocPanel');
    const tocList = document.getElementById('tocList');
    tocList.innerHTML = headings.map((h, i) => {
      const id = `sec-${i}`;
      h.id = id;
      const depth = h.tagName === 'H3' ? 'depth-3' : 'depth-2';
      return `<li><a class="${depth}" href="#${id}">${escapeHtml(h.textContent)}</a></li>`;
    }).join('');
    tocPanel.hidden = false;
    const links = [...tocList.querySelectorAll('a')];
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          links.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === `#${entry.target.id}`));
        }
      }
    }, { rootMargin: '-80px 0px -60% 0px', threshold: 0 });
    headings.forEach((h) => io.observe(h));
  }

  /* 上一篇 / 下一篇（基于最新列表的前 9 篇） */
  async function renderPostNav(currentSlug) {
    try {
      const { posts } = await fetchPosts({ sort: 'latest' });
      const idx = posts.findIndex((p) => p.slug === currentSlug);
      if (idx === -1) return;
      const newer = posts[idx - 1];
      const older = posts[idx + 1];
      const nav = document.getElementById('postNav');
      nav.innerHTML = `
        ${older ? `<a class="post-nav-card" href="./post.html?slug=${encodeURIComponent(older.slug)}"><small>← 上一篇</small><strong>${escapeHtml(older.title)}</strong></a>` : '<span></span>'}
        ${newer ? `<a class="post-nav-card next" href="./post.html?slug=${encodeURIComponent(newer.slug)}"><small>下一篇 →</small><strong>${escapeHtml(newer.title)}</strong></a>` : '<span></span>'}`;
    } catch { /* 静默：导航是锦上添花 */ }
  }

  /* 分享 */
  document.getElementById('shareBtn')?.addEventListener('click', async () => {
    const url = window.location.href;
    try {
      if (navigator.share) await navigator.share({ title: document.title, url });
      else {
        await navigator.clipboard.writeText(url);
        showSnackbar('链接已复制到剪贴板');
      }
    } catch { /* 用户取消分享 */ }
  });

  revealOnScroll();
}
