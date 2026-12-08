/**
 * 博客前台 · 首页（列表 / 搜索 / 排序 / 标签云 / 分类 / 归档）
 */

import { escapeHtml } from '../../shared/api.js';
import { revealOnScroll } from '../../shared/ui.js';
import { initLikeButtons } from '../../shared/likes.js';
import { page, DEMO } from './context.js';
import { fetchPosts, fetchCategories, fetchArchive, fetchTags } from './data.js';
import { cardHtml, skeletonCards } from './cards.js';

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