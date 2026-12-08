/**
 * 管理员面板逻辑
 *
 * 预览模式（GitHub Pages / 后端不可达）：任何密码都能登录，
 * 增删改查只在内存里进行，刷新即还原 —— 仅用于界面验收。
 */

import {
  api, apiHealth, escapeHtml, formatDate, API_BASE,
} from '../../shared/api.js';
import {
  initTheme, toggleTheme, bindDrawer, showSnackbar, confirmDialog, initSite,
} from '../../shared/ui.js';
import { DEMO_POSTS } from '../../shared/demo-data.js';

initTheme();
const HEALTH = await apiHealth();
if (HEALTH?.accent && window.BlogAccent) window.BlogAccent.apply(HEALTH.accent);
if (HEALTH?.site_name) initSite(undefined, HEALTH.site_name);
else initSite(undefined, undefined);
document.querySelectorAll('[data-theme-toggle]').forEach((btn) =>
  btn.addEventListener('click', toggleTheme));

const DEMO = !HEALTH;
const demoBanner = document.getElementById('adminDemoBanner');
if (DEMO && demoBanner) {
  demoBanner.hidden = false;
  document.getElementById('adminDemoBannerClose')
    ?.addEventListener('click', () => { demoBanner.hidden = true; });
}

const $ = (id) => document.getElementById(id);
const body = document.body;

/* ================================================================
   预览模式：内存数据存储
   ================================================================ */
let demoPosts = DEMO ? DEMO_POSTS.map((p) => ({ ...p, tags: [...p.tags] })) : [];
let demoId = 1000;
const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

/* —— 预览模式：设置也是可玩的内存数据（localStorage 持久化，仍仅供验收） —— */
const DEMO_SETTINGS_KEY = 'blog-demo-settings-v1';
const demoSettingsDefaults = {
  site_name: '我的博客',
  accent: '#0B57D0',
  storage_mode: 'disk',
  tg_bot_token: '',
  tg_chat_id: '',
  setup_completed: false,
};
function loadDemoSettings() {
  try {
    return { ...demoSettingsDefaults, ...(JSON.parse(localStorage.getItem(DEMO_SETTINGS_KEY)) || {}) };
  } catch {
    return { ...demoSettingsDefaults };
  }
}
function saveDemoSettings(patch) {
  const merged = { ...loadDemoSettings(), ...patch };
  try { localStorage.setItem(DEMO_SETTINGS_KEY, JSON.stringify(merged)); } catch { /* 忽略 */ }
  return merged;
}
const DEMO_DOMAIN_DEFAULTS = {
  settings: {
    mode: 'domain', userHost: '', adminHost: '',
    cdn: 'none', cdnName: 'Cloudflare', sslMode: 'auto',
    cfHttpPort: 80, cfHttpsPort: 443,
    realIpHeader: 'cf-connecting-ip', cfOnly: false,
    adminOrigin: null,
  },
  result: null,
};

const demoStore = {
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
   鉴权
   ================================================================ */
const loginForm = $('loginForm');
const loginError = $('loginError');
const loginSubmitBtn = $('loginSubmitBtn');
const passwordInput = $('passwordInput');

function setAuth(state) {
  body.dataset.auth = state;
  $('appView').hidden = state !== 'in';
  $('loginView').hidden = state === 'in';
}

function showLoginError(message) {
  loginError.textContent = message;
  loginError.hidden = false;
  loginError.classList.remove('shake');
  void loginError.offsetWidth; // 重置动画
  loginError.classList.add('shake');
}

$('togglePasswordBtn').addEventListener('click', () => {
  passwordInput.type = passwordInput.type === 'password' ? 'text' : 'password';
  passwordInput.focus();
});

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = passwordInput.value;
  if (!password) {
    showLoginError('请输入密码');
    return;
  }
  loginSubmitBtn.classList.add('loading');
  loginSubmitBtn.disabled = true;
  loginError.hidden = true;
  try {
    if (!DEMO) {
      await api('/api/admin/login', { method: 'POST', body: { password } });
    }
    passwordInput.value = '';
    await enterApp();
  } catch (err) {
    const status = err?.status;
    showLoginError(
      status === 401 ? '密码错误，请再试一次'
        : status === 429 ? '尝试过于频繁，请 5 分钟后再试'
        : `登录失败：${err.message || '未知错误'}`,
    );
  } finally {
    loginSubmitBtn.classList.remove('loading');
    loginSubmitBtn.disabled = false;
  }
});

async function logout() {
  if (!DEMO) {
    try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* 忽略：本地直接退出 */ }
  }
  setAuth('out');
  showSnackbar('已退出登录');
}
$('logoutBtnMobile')?.addEventListener('click', logout);
$('logoutBtnRail')?.addEventListener('click', logout);
$('logoutBtnSettings')?.addEventListener('click', logout);

/* ================================================================
   导航
   ================================================================ */
const sections = ['dashboard', 'posts', 'editor', 'settings'];
const drawerCtl = bindDrawer({
  toggle: $('adminMenuToggle'),
  drawer: $('adminDrawer'),
  scrim: $('adminDrawerScrim'),
});

function goSection(name) {
  if (!sections.includes(name)) return;
  if (name === 'settings' && typeof refreshMigrationView === 'function') refreshMigrationView();
  sections.forEach((s) => $(`section-${s}`).classList.toggle('active', s === name));
  document.querySelectorAll('.nav-btn[data-section]').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.section === name));
  drawerCtl?.setOpen(false);
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('.nav-btn[data-section]').forEach((btn) =>
  btn.addEventListener('click', () => goSection(btn.dataset.section)));
document.querySelectorAll('[data-section-link]').forEach((btn) =>
  btn.addEventListener('click', () => goSection(btn.dataset.sectionLink)));

/* ================================================================
   数据加载
   ================================================================ */
function statusChip(post) {
  return post.published
    ? '<span class="chip chip-status published">已发布</span>'
    : '<span class="chip chip-status draft">草稿</span>';
}
function shortDate(value) {
  if (!value) return '—';
  const d = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? escapeHtml(String(value))
    : d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

async function loadStats() {
  if (DEMO) return demoStore.stats();
  return api('/api/admin/stats');
}

async function refreshDashboard() {
  try {
    const stats = await loadStats();
    $('statTotal').textContent = stats.total_posts;
    $('statPublished').textContent = stats.published;
    $('statDrafts').textContent = stats.drafts;
    $('statViews').textContent = Number(stats.total_views).toLocaleString();
    const statLikes = $('statLikes');
    if (statLikes) statLikes.textContent = Number(stats.total_likes ?? 0).toLocaleString();
    $('dashboardGreeting').textContent = `共 ${stats.total_posts} 篇文章 · ${stats.tag_count} 个标签`;
    $('recentTable').querySelector('tbody').innerHTML = stats.recent.length
      ? stats.recent.map((p) => `
          <tr>
            <td class="title-cell"><strong>${escapeHtml(p.title)}</strong><code>/${escapeHtml(p.slug)}</code></td>
            <td>${statusChip(p)}</td>
            <td class="tag-mini">${(p.tags || []).slice(0, 2).map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join('')}</td>
            <td>${Number(p.view_count || 0).toLocaleString()}</td>
            <td>${shortDate(p.updated_at)}</td>
          </tr>`).join('')
      : '<tr><td colspan="5" class="muted">还没有文章，去写第一篇吧 ✍️</td></tr>';
  } catch (err) {
    console.error('仪表盘加载失败', err);
  }
}

/* ================================================================
   文章列表（过滤 + 搜索）
   ================================================================ */
const listState = { all: [], filter: 'all', q: '', page: 1, perPage: 20, total: 0, totalPages: 1 };
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
const postsTableBody = () => $('postsTable').querySelector('tbody');

function filteredPosts() {
  return listState.all.filter((p) => {
    if (listState.filter === 'published' && !p.published) return false;
    if (listState.filter === 'draft' && p.published) return false;
    if (listState.q) {
      const hay = `${p.title}\n${p.slug}\n${(p.tags || []).join('\n')}`.toLowerCase();
      if (!hay.includes(listState.q)) return false;
    }
    return true;
  });
}

function renderPostsTable(rows) {
  $('postsTotalLabel').textContent = String(listState.total);
  $('postsPageLabel').textContent = `第 ${listState.page} 页 / 共 ${listState.totalPages} 页`;
  $('postsPrevPage').disabled = listState.page <= 1;
  $('postsNextPage').disabled = listState.page >= listState.totalPages;
  postsTableBody().innerHTML = rows.length
    ? rows.map((p) => `
        <tr data-id="${p.id}">
          <td class="title-cell"><strong>${escapeHtml(p.title)}</strong><code>/${escapeHtml(p.slug)}</code></td>
          <td>${statusChip(p)}</td>
          <td>${Number(p.view_count || 0).toLocaleString()}</td>
          <td>${shortDate(p.updated_at)}</td>
          <td>
            <div class="row-actions">
              <button class="icon-btn" data-act="edit" title="编辑" aria-label="编辑 ${escapeHtml(p.title)}"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L10 16l-4 1 1-4z"/></svg></button>
              <button class="icon-btn" data-act="toggle" title="${p.published ? '转为草稿' : '发布'}" aria-label="${p.published ? '转为草稿' : '发布'}"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p.published
                ? '<path d="M9 12h6M12 9v6"/><circle cx="12" cy="12" r="9"/>'
                : '<path d="M5 12l7-7 7 7M12 5v14"/>'}</svg></button>
              <button class="icon-btn danger" data-act="delete" title="删除" aria-label="删除 ${escapeHtml(p.title)}"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M6.5 6l1.2 14a2 2 0 0 0 2 1.9h4.6a2 2 0 0 0 2-1.9L17.5 6"/></svg></button>
            </div>
          </td>
        </tr>`).join('')
    : '<tr><td colspan="5" class="muted">没有符合条件的文章</td></tr>';
}

async function refreshPosts() {
  try {
    if (DEMO) {
      listState.all = demoStore.listAll().map(demoStore.summaryOf);
      const filtered = filteredPosts();
      listState.total = filtered.length;
      listState.totalPages = Math.max(1, Math.ceil(filtered.length / listState.perPage));
      if (listState.page > listState.totalPages) listState.page = listState.totalPages;
      const start = (listState.page - 1) * listState.perPage;
      renderPostsTable(filtered.slice(start, start + listState.perPage));
      return;
    }
    const params = new URLSearchParams({ page: String(listState.page), per_page: String(listState.perPage) });
    if (listState.q) params.set('q', listState.q);
    if (listState.filter !== 'all') params.set('status', listState.filter);
    const data = await api(`/api/admin/posts?${params}`);
    listState.all = data.posts || [];
    listState.total = Number(data.total ?? listState.all.length);
    listState.totalPages = Math.max(1, Math.ceil(listState.total / listState.perPage));
    renderPostsTable(listState.all);
  } catch (err) {
    console.error('文章列表加载失败', err);
    showSnackbar('文章列表加载失败');
  }
}

const searchDebounced = debounce(() => { listState.page = 1; refreshPosts(); }, 280);
$('postsSearchInput').addEventListener('input', (e) => {
  listState.q = e.target.value.trim().toLowerCase();
  searchDebounced();
});
$('postsPrevPage')?.addEventListener('click', () => {
  if (listState.page > 1) { listState.page -= 1; refreshPosts(); }
});
$('postsNextPage')?.addEventListener('click', () => {
  if (listState.page < listState.totalPages) { listState.page += 1; refreshPosts(); }
});
$('postsFilterChips').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  listState.filter = btn.dataset.filter;
  listState.page = 1;
  document.querySelectorAll('#postsFilterChips .chip').forEach((c) => {
    const active = c === btn;
    c.classList.toggle('active', active);
    c.setAttribute('aria-selected', String(active));
  });
  refreshPosts();
});

$('postsTable').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.closest('tr').dataset.id);
  const post = listState.all.find((p) => p.id === id);
  if (!post) return;

  if (btn.dataset.act === 'edit') {
    await openEditor(id);
  } else if (btn.dataset.act === 'toggle') {
    await togglePublish(id);
  } else if (btn.dataset.act === 'delete') {
    await askDelete(post);
  }
});

async function togglePublish(id) {
  try {
    if (DEMO) {
      const published = demoStore.togglePublish(id);
      showSnackbar(published ? '已发布 🎉' : '已转为草稿');
    } else {
      const { published } = await api(`/api/admin/posts/${id}/toggle-publish`, { method: 'POST' });
      showSnackbar(published ? '已发布 🎉' : '已转为草稿');
    }
    await refreshAll();
  } catch (err) {
    showSnackbar(`操作失败：${err.message}`);
  }
}

async function askDelete(post) {
  const ok = await confirmDialog({
    title: '删除文章',
    message: `确定删除《${post.title}》吗？此操作无法撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    if (DEMO) demoStore.remove(post.id);
    else await api(`/api/admin/posts/${post.id}`, { method: 'DELETE' });
    showSnackbar('已删除');
    await refreshAll();
  } catch (err) {
    showSnackbar(`删除失败：${err.message}`);
  }
}

/* ================================================================
   编辑器
   ================================================================ */
const editorForm = $('editorForm');
const fieldTitle = $('fieldTitle');
const fieldSlug = $('fieldSlug');
const fieldTags = $('fieldTags');
const fieldExcerpt = $('fieldExcerpt');
const fieldCategory = $('fieldCategory');
const fieldEffectPreset = $('fieldEffectPreset');
const fieldEffectCss = $('fieldEffectCss');
const fieldEffectJs = $('fieldEffectJs');
const categoryOptions = $('categoryOptions');
const fieldContent = $('fieldContent');
const fieldPublished = $('fieldPublished');

/** 分类 datalist：文章表单里输入新分类名即可自动创建 */
async function refreshCategoryOptions() {
  if (!categoryOptions) return;
  try {
    let names = [];
    if (DEMO) {
      names = [...new Set(DEMO_POSTS.map((p) => p.category).filter(Boolean))];
    } else {
      const { categories } = await api('/api/admin/categories');
      names = (categories || []).map((c) => c.name);
    }
    categoryOptions.innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join('');
  } catch (err) {
    console.warn('分类列表加载失败', err);
  }
}
const editorHeading = $('editorHeading');
const publishBtn = $('publishBtn');
const deletePostBtn = $('deletePostBtn');
const paneWrap = document.querySelector('.editor-panes');
const previewBody = $('previewBody');
const previewPlaceholder = $('previewPlaceholder');

const editorState = { editingId: null, dirty: false, slugTouched: false, previewTimer: null };

function slugify(text) {
  let out = '';
  let lastDash = true;
  for (const ch of String(text).toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) { out += ch; lastDash = false; }
    else if (!lastDash) { out += '-'; lastDash = true; }
  }
  return out.replace(/-+$/,'').replace(/^-+/, '').slice(0, 128);
}

function setDirty(v) {
  editorState.dirty = v;
}
window.addEventListener('beforeunload', (e) => {
  if (editorState.dirty) { e.preventDefault(); e.returnValue = ''; }
});

function resetEditor() {
  editorState.editingId = null;
  editorState.slugTouched = false;
  setDirty(false);
  editorForm.reset();
  $('editorPostId').value = '';
  if (fieldCategory) fieldCategory.value = '';
  if (fieldEffectPreset) fieldEffectPreset.value = '';
  if (fieldEffectCss) fieldEffectCss.value = '';
  if (fieldEffectJs) fieldEffectJs.value = '';
  editorHeading.textContent = '写新文章';
  publishBtn.innerHTML = '发布文章';
  deletePostBtn.hidden = true;
  previewBody.hidden = true;
  previewPlaceholder.hidden = false;
  paneWrap.dataset.tab = 'edit';
  syncEditorTabs();
}

async function openEditor(id) {
  resetEditor();
  try {
    let post;
    if (DEMO) {
      post = demoStore.get(id);
      if (!post) throw new Error('文章不存在');
      post = { category: null, effect_preset: '', effect_css: '', effect_js: '', ...post };
    } else {
      post = await api(`/api/admin/posts/${id}`);
    }
    editorState.editingId = id;
    editorState.slugTouched = true; // 编辑已有文章时不覆盖 slug
    fieldTitle.value = post.title;
    fieldSlug.value = post.slug;
    fieldTags.value = (post.tags || []).join(', ');
    fieldExcerpt.value = post.excerpt || '';
    if (fieldCategory) fieldCategory.value = post.category || '';
    if (fieldEffectPreset) fieldEffectPreset.value = post.effect_preset || '';
    if (fieldEffectCss) fieldEffectCss.value = post.effect_css || '';
    if (fieldEffectJs) fieldEffectJs.value = post.effect_js || '';
    fieldContent.value = post.content_md || '';
    fieldPublished.checked = !!post.published;
    editorHeading.textContent = '编辑文章';
    publishBtn.innerHTML = '更新文章';
    deletePostBtn.hidden = false;
    goSection('editor');
    schedulePreview(0);
  } catch (err) {
    showSnackbar(`加载文章失败：${err.message}`);
  }
}

fieldTitle.addEventListener('input', () => {
  if (!editorState.slugTouched) fieldSlug.value = slugify(fieldTitle.value);
  setDirty(true);
  schedulePreview();
});
fieldSlug.addEventListener('input', () => {
  editorState.slugTouched = fieldSlug.value.trim() !== '';
  setDirty(true);
});
[fieldTags, fieldExcerpt, fieldContent, fieldCategory, fieldEffectCss, fieldEffectJs].filter(Boolean).forEach((el) =>
  el.addEventListener('input', () => { setDirty(true); schedulePreview(); }));
fieldEffectPreset?.addEventListener('change', () => setDirty(true));
fieldPublished.addEventListener('change', () => setDirty(true));

/* —— 移动端「编辑 / 预览」切换 —— */
const tabEditBtn = $('tabEditBtn');
const tabPreviewBtn = $('tabPreviewBtn');
function syncEditorTabs() {
  const tab = paneWrap.dataset.tab || 'edit';
  tabEditBtn.classList.toggle('active', tab === 'edit');
  tabPreviewBtn.classList.toggle('active', tab === 'preview');
  tabEditBtn.setAttribute('aria-selected', String(tab === 'edit'));
  tabPreviewBtn.setAttribute('aria-selected', String(tab === 'preview'));
}
tabEditBtn.addEventListener('click', () => { paneWrap.dataset.tab = 'edit'; syncEditorTabs(); });
tabPreviewBtn.addEventListener('click', () => { paneWrap.dataset.tab = 'preview'; syncEditorTabs(); });

/* —— 实时预览（250ms 防抖） —— */
function schedulePreview(delay = 250) {
  clearTimeout(editorState.previewTimer);
  editorState.previewTimer = setTimeout(renderPreview, delay);
}

/** 预览模式（无后端）专用的迷你 Markdown 渲染器，仅供肉眼验收 */
function miniMarkdown(src) {
  const escaped = escapeHtml(src);
  const blocks = escaped.split(/\n{2,}/);
  return blocks.map((block) => {
    const b = block.trim();
    if (!b) return '';
    if (b.startsWith('```')) {
      return `<pre><code>${b.replace(/^```\w*\n?/, '').replace(/```$/, '')}</code></pre>`;
    }
    const heading = b.match(/^(#{1,4})\s+(.*)$/);
    if (heading) return `<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`;
    if (/^[-*]\s/.test(b)) {
      return `<ul>${b.split('\n').map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
    }
    return `<p>${inline(b.replace(/\n/g, '<br>'))}</p>`;
  }).join('');
  function inline(s) {
    return s
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  }
}

async function renderPreview() {
  const md = fieldContent.value.trim();
  if (!md) {
    previewBody.hidden = true;
    previewPlaceholder.hidden = false;
    return;
  }
  try {
    const html = DEMO
      ? miniMarkdown(md)
      : (await api('/api/admin/preview', { method: 'POST', body: { content_md: md } })).html;
    previewBody.innerHTML = html;
    previewBody.hidden = false;
    previewPlaceholder.hidden = true;
  } catch (err) {
    console.warn('预览失败', err);
  }
}

/* —— 提交（保存草稿 / 发布 / 更新） —— */
function parseTags(raw) {
  const seen = new Set();
  return raw.split(/[,，]/)
    .map((t) => t.trim().replace(/^#/, ''))
    .filter((t) => t && !seen.has(t) && seen.add(t))
    .slice(0, 10);
}

async function submitEditor({ forceDraft = false } = {}) {
  const title = fieldTitle.value.trim();
  if (!title) {
    showSnackbar('标题不能为空');
    fieldTitle.focus();
    return;
  }
  const payload = {
    slug: fieldSlug.value.trim() || undefined,
    title,
    excerpt: fieldExcerpt.value.trim(),
    content_md: fieldContent.value,
    tags: parseTags(fieldTags.value),
    published: forceDraft ? false : fieldPublished.checked,
    category: fieldCategory ? fieldCategory.value.trim() : undefined,
    effect_preset: fieldEffectPreset ? fieldEffectPreset.value : undefined,
    effect_css: fieldEffectCss ? fieldEffectCss.value : undefined,
    effect_js: fieldEffectJs ? fieldEffectJs.value : undefined,
  };
  try {
    let result;
    if (DEMO) {
      result = editorState.editingId
        ? demoStore.update(editorState.editingId, payload)
        : demoStore.create(payload);
    } else if (editorState.editingId) {
      result = await api(`/api/admin/posts/${editorState.editingId}`, { method: 'PUT', body: payload });
    } else {
      result = await api('/api/admin/posts', { method: 'POST', body: payload });
    }
    setDirty(false);
    editorState.slugTouched = false;
    showSnackbar(payload.published ? '已发布 🎉' : '已保存为草稿');
    resetEditor();
    await refreshAll();
    goSection('posts');
    return result;
  } catch (err) {
    if (err?.status === 409) {
      fieldSlug.classList.add('error');
      fieldSlug.focus();
      showSnackbar('slug 已被占用，请换一个');
    } else {
      showSnackbar(`保存失败：${err.message}`);
    }
  }
}

$('saveDraftBtn').addEventListener('click', () => submitEditor({ forceDraft: true }));
editorForm.addEventListener('submit', (e) => { e.preventDefault(); submitEditor(); });

deletePostBtn.addEventListener('click', async () => {
  if (!editorState.editingId) return;
  const post = listState.all.find((p) => p.id === editorState.editingId) || { id: editorState.editingId, title: fieldTitle.value || '这篇文章' };
  const ok = await confirmDialog({
    title: '删除文章',
    message: `确定删除《${post.title}》吗？此操作无法撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    if (DEMO) demoStore.remove(editorState.editingId);
    else await api(`/api/admin/posts/${editorState.editingId}`, { method: 'DELETE' });
    setDirty(false);
    showSnackbar('已删除');
    resetEditor();
    await refreshAll();
    goSection('posts');
  } catch (err) {
    showSnackbar(`删除失败：${err.message}`);
  }
});

/* ================================================================
   设置：修改密码
   ================================================================ */
$('passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const current = form.current.value;
  const next = form.next.value;
  const confirm = form.confirm.value;
  if (next !== confirm) {
    showSnackbar('两次输入的新密码不一致');
    form.confirm.focus();
    return;
  }
  try {
    if (DEMO) {
      if (!current) { showSnackbar('请输入当前密码'); return; }
    } else {
      await api('/api/admin/password', { method: 'POST', body: { current, next } });
    }
    form.reset();
    showSnackbar('密码已更新');
  } catch (err) {
    showSnackbar(err?.status === 400 ? '当前密码不正确' : `修改失败：${err.message}`);
  }
});

/* ================================================================
   启动
   ================================================================ */
async function refreshAll() {
  await Promise.all([refreshDashboard(), refreshPosts(), refreshCategoryOptions()]);
}

async function enterApp() {
  setAuth('in');
  await refreshAll();
}

(async function boot() {
  if (DEMO) {
    setAuth('out'); // 预览模式：停在登录页，任意密码即可进入
    return;
  }
  try {
    await api('/api/admin/me');
    await enterApp();
  } catch {
    setAuth('out');
  }
})();

/* ================================================================
   设置：站点与主题色
   ================================================================ */
const ACCENT_PRESETS = ['#0B57D0', '#0078D4', '#0F766E', '#15803D', '#B45309', '#C2410C', '#B91C1C', '#BE185D', '#33415C', '#2F3E46'];
const normalizeHex = (v) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(v).trim());
  return m ? '#' + m[1].toUpperCase() : null;
};
let accentDraft = '#0B57D0';
let siteDraft = { site_name: '我的博客', storage_mode: 'disk', tg_bot_token_set: false, tg_chat_id: '' };

function syncSwatches(container, hex) {
  if (!container) return;
  container.querySelectorAll('[data-accent]').forEach((btn) => {
    btn.setAttribute('aria-checked', String(btn.dataset.accent.toUpperCase() === hex.toUpperCase()));
  });
}
function renderSwatches(container, onPick) {
  if (!container) return;
  container.innerHTML = ACCENT_PRESETS.map((hex) =>
    `<button type="button" class="accent-swatch" role="radio" aria-checked="false" data-accent="${hex}" style="background:${hex}" aria-label="主题色 ${hex}"></button>`).join('');
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-accent]');
    if (btn) onPick(btn.dataset.accent);
  });
}
function applyAccentEverywhere(hex) {
  if (window.BlogAccent) window.BlogAccent.apply(hex);
}
function setAccentDraft(hex, { applyLive = true } = {}) {
  const norm = normalizeHex(hex) || accentDraft;
  accentDraft = norm;
  const upper = norm.toUpperCase();
  for (const id of ['accentHex', 'wizAccentHex']) { const el = $(id); if (el) el.value = upper; }
  for (const id of ['accentCustom', 'wizAccentCustom']) { const el = $(id); if (el) el.value = norm.toLowerCase(); }
  $('accentPill').textContent = upper;
  $('wizSummaryHex').textContent = upper;
  $('wizSummaryDot').style.background = upper;
  syncSwatches($('accentSwatches'), norm);
  syncSwatches($('wizAccentSwatches'), norm);
  if (applyLive) applyAccentEverywhere(norm);
}

renderSwatches($('accentSwatches'), (hex) => setAccentDraft(hex));
renderSwatches($('wizAccentSwatches'), (hex) => setAccentDraft(hex));
for (const id of ['accentHex', 'wizAccentHex']) {
  $(id)?.addEventListener('change', (e) => setAccentDraft(e.target.value));
  $(id)?.addEventListener('input', (e) => { const n = normalizeHex(e.target.value); if (n) setAccentDraft(n); });
}
for (const id of ['accentCustom', 'wizAccentCustom']) {
  $(id)?.addEventListener('input', (e) => setAccentDraft(e.target.value));
}

$('siteForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const siteName = $('siteNameInput').value.trim();
  if (!siteName) { showSnackbar('站点名不能为空'); return; }
  try {
    if (DEMO) {
      saveDemoSettings({ site_name: siteName, accent: accentDraft });
    } else {
      await api('/api/admin/settings', { method: 'PUT', body: { site_name: siteName, accent: accentDraft } });
    }
    document.querySelectorAll('[data-site-name]').forEach((el) => { el.textContent = siteName; });
    document.title = `${siteName} · 管理后台`;
    showSnackbar('站点设置已保存');
  } catch (err) {
    showSnackbar(`保存失败：${err.message}`);
  }
});

/* ================================================================
   设置：存储（磁盘 / Telegram）
   ================================================================ */
function setStoragePill(mode) {
  const label = mode === 'telegram' ? 'Telegram' : '磁盘';
  $('storagePill').textContent = label;
  const hint = $('storageModeHint'); if (hint) hint.textContent = label;
}
function syncStorageFields(mode) {
  $('tgFields').hidden = mode !== 'telegram';
  $('wizTgFields').hidden = mode !== 'telegram';
}
for (const input of document.querySelectorAll('input[name="storageMode"]')) {
  input.addEventListener('change', () => syncStorageFields(input.value));
}
for (const input of document.querySelectorAll('input[name="wizStorageMode"]')) {
  input.addEventListener('change', () => syncStorageFields(input.value));
}
$('tgTokenToggle')?.addEventListener('click', () => {
  const el = $('tgTokenInput');
  el.type = el.type === 'password' ? 'text' : 'password';
});

async function saveStorageSettings() {
  const mode = document.querySelector('input[name="storageMode"]:checked')?.value || 'disk';
  const token = $('tgTokenInput').value.trim();
  const chat = $('tgChatIdInput').value.trim();
  if (mode === 'telegram' && !token && !siteDraft.tg_bot_token_set) {
    showSnackbar('请填写 Bot Token'); return false;
  }
  if (mode === 'telegram' && !chat) { showSnackbar('请填写 Chat ID'); return false; }
  try {
    if (DEMO) {
      const patch = { storage_mode: mode, tg_chat_id: chat };
      if (token) patch.tg_bot_token = token;
      const saved = saveDemoSettings(patch);
      siteDraft.tg_bot_token_set = Boolean(saved.tg_bot_token);
      siteDraft.tg_chat_id = saved.tg_chat_id;
      siteDraft.storage_mode = mode;
    } else {
      const body = { storage_mode: mode, tg_chat_id: chat };
      if (token) body.tg_bot_token = token;
      const saved = await api('/api/admin/settings', { method: 'PUT', body });
      siteDraft = { ...siteDraft, storage_mode: saved.storage_mode, tg_chat_id: saved.tg_chat_id, tg_bot_token_set: saved.tg_bot_token_set };
      $('tgTokenInput').value = '';
      $('tgTokenInput').placeholder = saved.tg_bot_token_set ? `已保存（${saved.tg_bot_token_hint}）` : '123456789:AA-…';
    }
    setStoragePill(mode);
    showSnackbar('存储设置已保存');
    return true;
  } catch (err) {
    showSnackbar(`保存失败：${err.message}`);
    return false;
  }
}
$('storageSaveBtn')?.addEventListener('click', saveStorageSettings);

async function testTelegram(tokenId, chatId, resultId) {
  const token = $(tokenId).value.trim();
  const chat = $(chatId).value.trim();
  const result = $(resultId);
  result.textContent = '连接中…';
  result.className = 'small';
  try {
    if (DEMO) {
      await new Promise((r) => setTimeout(r, 650));
      if (!chat) throw new Error('请先填写 Chat ID');
      result.textContent = '已连接 @demo_blog_bot（预览数据）';
      result.classList.add('ok');
      return;
    }
    const body = {};
    if (token) body.tgBotToken = token;
    if (chat) body.tgChatId = chat;
    const res = await api('/api/admin/settings/test-telegram', { method: 'POST', body });
    result.textContent = `已连接 @${res.bot}（${res.chat}）`;
    result.classList.add('ok');
  } catch (err) {
    result.textContent = `连接失败：${err?.message || '未知错误'}`;
    result.classList.add('err');
  }
}
$('tgTestBtn')?.addEventListener('click', () => testTelegram('tgTokenInput', 'tgChatIdInput', 'tgTestResult'));
$('wizTgTestBtn')?.addEventListener('click', () => testTelegram('wizTgToken', 'wizTgChat', 'wizTgTestResult'));

/* ================================================================
   设置：域名与 CDN（n-ui 同款：用户端 / 管理端独立回源）
   ================================================================ */
const HTTP_PORT_PRESETS = [80, 8080, 8880, 2052, 2082, 2086, 2095];
const HTTPS_PORT_PRESETS = [443, 2053, 2083, 2087, 2096, 8443];

function renderPortChips(containerId, ports, inputId) {
  const box = $(containerId);
  if (!box) return;
  box.innerHTML = ports.map((p) => `<button type="button" class="port-chip" data-port="${p}">${p}</button>`).join('');
  box.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-port]');
    if (chip) $(inputId).value = chip.dataset.port;
  });
}
renderPortChips('httpPortChips', HTTP_PORT_PRESETS, 'cfHttpPortInput');
renderPortChips('httpsPortChips', HTTPS_PORT_PRESETS, 'cfHttpsPortInput');

const domainEls = {
  userHost: $('userHostInput'),
  adminHost: $('adminHostInput'),
  orangeCloud: $('orangeCloudToggle'),
  cdnFields: $('cdnFields'),
  cdn: $('cdnSelect'),
  cdnName: $('cdnNameInput'),
  sslMode: $('sslModeSelect'),
  httpPort: $('cfHttpPortInput'),
  httpsPort: $('cfHttpsPortInput'),
  realIpHeader: $('realIpHeaderSelect'),
  cfOnly: $('cfOnlyToggle'),
  userCertFields: $('userCertFields'),
  userCertPem: $('userCertPem'),
  userKeyPem: $('userKeyPem'),
  adminOriginToggle: $('adminOriginToggle'),
  adminOriginFields: $('adminOriginFields'),
  adminCdn: $('adminCdnSelect'),
  adminSslMode: $('adminSslModeSelect'),
  adminHttpPort: $('adminCfHttpPortInput'),
  adminHttpsPort: $('adminCfHttpsPortInput'),
  adminRealIpHeader: $('adminRealIpHeaderSelect'),
  adminCfOnly: $('adminCfOnlyToggle'),
  adminCertFields: $('adminCertFields'),
  adminCertPem: $('adminCertPem'),
  adminKeyPem: $('adminKeyPem'),
  pill: $('domainStatusPill'),
  hint: $('orangeCloudHint'),
  warnings: $('domainWarnings'),
  result: $('domainApplyResult'),
  preview: $('nginxPreview'),
};

function syncDomainVisibility() {
  const cdnOn = domainEls.orangeCloud.checked;
  domainEls.cdnFields.hidden = !cdnOn;
  const ssl = domainEls.sslMode.value;
  domainEls.userCertFields.hidden = !(cdnOn && ssl !== 'flexible');
  domainEls.adminOriginFields.hidden = !domainEls.adminOriginToggle.checked;
  const adminSsl = domainEls.adminSslMode.value;
  domainEls.adminCertFields.hidden = !(domainEls.adminOriginToggle.checked && domainEls.adminCdn.value !== 'none' && adminSsl !== 'flexible');
  domainEls.pill.textContent = cdnOn ? (domainEls.cdn.value === 'cloudflare' ? 'CF 小黄云' : '第三方 CDN') : '直连';
  domainEls.hint.textContent = cdnOn
    ? '开启 = 橙云代理，源站只接受 CDN 回源；按下方选择回源端口与加密规则'
    : '关闭 = 直连源站，HTTP 80 → HTTPS 443（Let’s Encrypt）';
}
domainEls.orangeCloud?.addEventListener('change', syncDomainVisibility);
domainEls.sslMode?.addEventListener('change', syncDomainVisibility);
domainEls.cdn?.addEventListener('change', syncDomainVisibility);
domainEls.adminOriginToggle?.addEventListener('change', syncDomainVisibility);
domainEls.adminCdn?.addEventListener('change', syncDomainVisibility);
domainEls.adminSslMode?.addEventListener('change', syncDomainVisibility);

function adminOriginFromForm() {
  return {
    cdn: domainEls.adminCdn.value,
    cdnName: domainEls.adminCdn.value === 'cloudflare' ? 'Cloudflare' : domainEls.adminCdn.value === 'custom' ? '第三方 CDN' : '',
    sslMode: domainEls.adminCdn.value === 'none' ? 'auto' : domainEls.adminSslMode.value,
    cfHttpPort: Number(domainEls.adminHttpPort.value) || 80,
    cfHttpsPort: Number(domainEls.adminHttpsPort.value) || 443,
    realIpHeader: domainEls.adminRealIpHeader.value,
    cfOnly: domainEls.adminCfOnly.checked,
  };
}
function collectDomainForm() {
  const cdnOn = domainEls.orangeCloud.checked;
  return {
    mode: 'domain',
    userHost: domainEls.userHost.value.trim().toLowerCase(),
    adminHost: domainEls.adminHost.value.trim().toLowerCase(),
    cdn: cdnOn ? domainEls.cdn.value : 'none',
    cdnName: cdnOn ? (domainEls.cdnName.value.trim() || (domainEls.cdn.value === 'cloudflare' ? 'Cloudflare' : '第三方 CDN')) : '',
    sslMode: cdnOn ? domainEls.sslMode.value : 'auto',
    cfHttpPort: Number(domainEls.httpPort.value) || 80,
    cfHttpsPort: Number(domainEls.httpsPort.value) || 443,
    realIpHeader: domainEls.realIpHeader.value,
    cfOnly: cdnOn && domainEls.cfOnly.checked,
    adminOrigin: domainEls.adminOriginToggle.checked ? adminOriginFromForm() : null,
  };
}
function collectCerts() {
  const certs = {};
  const uPem = domainEls.userCertPem.value.trim(), uKey = domainEls.userKeyPem.value.trim();
  if (uPem || uKey) {
    if (!uPem || !uKey) throw new Error('用户端证书需要 PEM 和私钥一起填写');
    certs.user = { certPem: uPem, keyPem: uKey };
  }
  const aPem = domainEls.adminCertPem.value.trim(), aKey = domainEls.adminKeyPem.value.trim();
  if (aPem || aKey) {
    if (!aPem || !aKey) throw new Error('管理端证书需要 PEM 和私钥一起填写');
    certs.admin = { certPem: aPem, keyPem: aKey };
  }
  return certs;
}
function renderDomainWarnings(warnings) {
  const list = domainEls.warnings;
  if (!warnings || warnings.length === 0) { list.hidden = true; list.innerHTML = ''; return; }
  list.innerHTML = warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('');
  list.hidden = false;
}
function renderDomainResult(result) {
  const el = domainEls.result;
  if (!result) { el.className = 'apply-result'; el.textContent = ''; return; }
  const ok = Boolean(result.ok);
  el.className = `apply-result ${ok ? 'ok' : 'err'}`;
  el.textContent = ok
    ? `已应用（${result.appliedAt || ''}）：用户端 ${result.urls?.userUrl || ''}${result.urls?.adminUrl ? ' · 管理端 ' + result.urls.adminUrl : ''}`
    : `未生效（已回滚）：${result.error || '未知错误'}`;
}
function fillDomainForm(s, result) {
  domainEls.userHost.value = s.userHost || '';
  domainEls.adminHost.value = s.adminHost || '';
  const cdnOn = s.cdn && s.cdn !== 'none';
  domainEls.orangeCloud.checked = Boolean(cdnOn);
  domainEls.cdn.value = s.cdn === 'custom' ? 'custom' : 'cloudflare';
  domainEls.cdnName.value = s.cdnName || '';
  domainEls.sslMode.value = ['flexible', 'full', 'strict'].includes(s.sslMode) ? s.sslMode : 'flexible';
  domainEls.httpPort.value = s.cfHttpPort ?? 80;
  domainEls.httpsPort.value = s.cfHttpsPort ?? 443;
  domainEls.realIpHeader.value = s.realIpHeader || 'cf-connecting-ip';
  domainEls.cfOnly.checked = Boolean(s.cfOnly);
  const ao = s.adminOrigin;
  domainEls.adminOriginToggle.checked = Boolean(ao);
  if (ao) {
    domainEls.adminCdn.value = ['none', 'cloudflare', 'custom'].includes(ao.cdn) ? ao.cdn : 'cloudflare';
    domainEls.adminSslMode.value = ['flexible', 'full', 'strict'].includes(ao.sslMode) ? ao.sslMode : 'full';
    domainEls.adminHttpPort.value = ao.cfHttpPort ?? 8081;
    domainEls.adminHttpsPort.value = ao.cfHttpsPort ?? 8443;
    domainEls.adminRealIpHeader.value = ao.realIpHeader || 'cf-connecting-ip';
    domainEls.adminCfOnly.checked = Boolean(ao.cfOnly);
  }
  syncDomainVisibility();
  renderDomainWarnings(null);
  renderDomainResult(result);
}
async function loadDomain() {
  if (DEMO) {
    fillDomainForm(JSON.parse(JSON.stringify(DEMO_DOMAIN_DEFAULTS.settings)), null);
    $('domainDemoNote').hidden = false;
    return;
  }
  try {
    const data = await api('/api/admin/domain');
    fillDomainForm(data.settings, data.result || null);
    $('domainDemoNote').hidden = true;
  } catch (err) {
    console.warn('域名配置加载失败', err);
  }
}
function demoNginxPreview(s) {
  const block = (host, port, tls) => [
    `server {`,
    `    listen ${port}${tls ? ' ssl' : ''};`,
    `    server_name ${host || 'blog.example.com'};`,
    `    client_max_body_size 16m;`,
    tls ? `    ssl_certificate     /var/lib/blog/certs/…pem;\n    ssl_certificate_key /var/lib/blog/certs/….key;` : '',
    `    location / { proxy_pass http://127.0.0.1:8080; }`,
    `}`,
  ].filter(Boolean).join('\n');
  if (s.cdn === 'none') return `# 直连模式（Let's Encrypt）\n${block(s.userHost, 443, true)}\n\n# HTTP → HTTPS 跳转\nserver { listen 80; server_name ${s.userHost || 'blog.example.com'}; location / { return 301 https://$host$request_uri; } }`;
  const https = s.sslMode !== 'flexible';
  const lines = [`# CDN：${s.cdnName || s.cdn} · ${s.sslMode}`, block(s.userHost, https ? s.cfHttpsPort : s.cfHttpPort, https)];
  if (s.adminHost) lines.push('', `# 管理端：${s.adminHost}`, block(s.adminHost, https ? (s.adminOrigin?.cfHttpsPort ?? s.cfHttpsPort) : (s.adminOrigin?.cfHttpPort ?? s.cfHttpPort), https));
  return lines.join('\n');
}

$('domainSaveBtn')?.addEventListener('click', async () => {
  if (DEMO) { showSnackbar('预览环境不能保存域名配置（需真实服务器）'); return; }
  try {
    const data = await api('/api/admin/domain', { method: 'PUT', body: collectDomainForm() });
    renderDomainWarnings(data.warnings);
    showSnackbar('域名配置已保存（尚未重载，点「应用更改」生效）');
  } catch (err) {
    showSnackbar(`保存失败：${err.message}`);
  }
});
$('domainPreviewBtn')?.addEventListener('click', async () => {
  const pre = domainEls.preview;
  try {
    const s = collectDomainForm();
    if (DEMO) {
      pre.textContent = demoNginxPreview(s);
    } else {
      const data = await api('/api/admin/domain/preview', { method: 'POST', body: s });
      pre.textContent = data.nginx;
      renderDomainWarnings(data.warnings);
    }
    pre.hidden = false;
  } catch (err) {
    showSnackbar(`预览失败：${err.message}`);
  }
});
$('domainApplyBtn')?.addEventListener('click', async () => {
  if (DEMO) { showSnackbar('预览环境不能应用域名配置（需真实服务器）'); return; }
  let certs, body;
  try {
    certs = collectCerts();
    body = { settings: collectDomainForm(), certs };
  } catch (err) {
    showSnackbar(err.message);
    return;
  }
  const ok = await confirmDialog({
    title: '应用域名更改',
    message: '将写入 Nginx 配置并重载服务；任一步失败会整体回滚。期间站点可能短暂抖动。继续？',
    confirmText: '应用并重载',
  });
  if (!ok) return;
  domainEls.result.className = 'apply-result';
  domainEls.result.textContent = '正在应用…';
  domainEls.result.style.display = 'block';
  try {
    const data = await api('/api/admin/domain/apply', { method: 'POST', body });
    renderDomainWarnings(data.warnings);
    domainEls.result.className = 'apply-result ok';
    domainEls.result.textContent = '已应用：配置已写入并完成 Nginx 重载。';
    showSnackbar('域名配置已生效');
  } catch (err) {
    domainEls.result.className = 'apply-result err';
    domainEls.result.textContent = `应用失败（已回滚）：${err.message}`;
    showSnackbar('域名应用失败，已回滚');
  }
});

/* ================================================================
   首次设置向导
   ================================================================ */
const wizard = $('setupWizard');
let wizardStep = 1;
const WIZARD_MAX = 4;

function syncWizard() {
  document.querySelectorAll('.wizard-step').forEach((el) =>
    el.classList.toggle('active', Number(el.dataset.step) === wizardStep));
  document.querySelectorAll('#wizardDots li').forEach((li) => {
    const n = Number(li.dataset.dot);
    li.classList.toggle('active', n === wizardStep);
    li.classList.toggle('done', n < wizardStep);
  });
  $('wizardBackBtn').disabled = wizardStep === 1;
  $('wizardNextBtn').textContent = wizardStep === WIZARD_MAX ? '进入后台' : '下一步';
  if (wizardStep === WIZARD_MAX) {
    $('wizSummaryName').textContent = $('wizSiteName').value.trim() || '我的博客';
    $('wizSummaryStorage').textContent = (document.querySelector('input[name="wizStorageMode"]:checked')?.value === 'telegram')
      ? 'Telegram Bot（加密）' : '服务器本地磁盘';
  }
}
function openWizard() {
  wizardStep = 1;
  syncWizard();
  wizard.hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('wizSiteName').focus(), 80);
}
function closeWizard() {
  wizard.hidden = true;
  document.body.style.overflow = '';
}
$('wizardBackBtn')?.addEventListener('click', () => { if (wizardStep > 1) { wizardStep -= 1; syncWizard(); } });
$('wizardSkipBtn')?.addEventListener('click', closeWizard);
$('wizardSkipFootBtn')?.addEventListener('click', closeWizard);
$('rerunWizardBtn')?.addEventListener('click', openWizard);

function wizardValidateStep() {
  if (wizardStep === 1) {
    const name = $('wizSiteName').value.trim();
    if (!name) { showSnackbar('请输入站点名称'); $('wizSiteName').focus(); return false; }
    return true;
  }
  if (wizardStep === 3) {
    const mode = document.querySelector('input[name="wizStorageMode"]:checked')?.value;
    if (mode === 'telegram') {
      if (!$('wizTgToken').value.trim()) { showSnackbar('请填写 Bot Token，或先切换为本地磁盘'); $('wizTgToken').focus(); return false; }
      if (!$('wizTgChat').value.trim()) { showSnackbar('请填写 Chat ID，或先切换为本地磁盘'); $('wizTgChat').focus(); return false; }
    }
    return true;
  }
  return true;
}
$('wizardNextBtn')?.addEventListener('click', async () => {
  if (wizardStep < WIZARD_MAX) {
    if (!wizardValidateStep()) return;
    wizardStep += 1;
    syncWizard();
    return;
  }
  // 完成：写入设置（含 setup_completed）
  const name = $('wizSiteName').value.trim() || '我的博客';
  const mode = document.querySelector('input[name="wizStorageMode"]:checked')?.value || 'disk';
  const body = { site_name: name, accent: accentDraft, storage_mode: mode, setup_completed: true };
  if (mode === 'telegram') {
    body.tg_bot_token = $('wizTgToken').value.trim();
    body.tg_chat_id = $('wizTgChat').value.trim();
  } else {
    body.tg_chat_id = '';
  }
  try {
    if (DEMO) {
      saveDemoSettings(body);
    } else {
      await api('/api/admin/settings', { method: 'PUT', body });
    }
    $('siteNameInput').value = name;
    document.querySelectorAll('[data-site-name]').forEach((el) => { el.textContent = name; });
    document.title = `${name} · 管理后台`;
    setStoragePill(mode);
    syncStorageFields(mode);
    closeWizard();
    showSnackbar(`「${name}」设置完成，欢迎使用`);
  } catch (err) {
    showSnackbar(`保存失败：${err.message}`);
  }
});
wizard?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
    e.preventDefault();
    $('wizardNextBtn').click();
  }
});

/* ================================================================
   编辑器：图片上传（插入 Markdown）
   ================================================================ */
const imageFileInput = $('imageFileInput');
const uploadProgress = $('uploadProgress');
const uploadProgressBar = $('uploadProgressBar');

function escapeMdAlt(s) {
  return String(s).replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim() || '图片';
}
function insertMarkdownAtCursor(text) {
  const el = fieldContent;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.setRangeText(text, start, end, 'end');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  setDirty(true);
  schedulePreview();
  el.focus();
}
$('insertImageBtn')?.addEventListener('click', () => imageFileInput?.click());
imageFileInput?.addEventListener('change', () => {
  const file = imageFileInput.files?.[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { showSnackbar('单张图片不能超过 8MB'); imageFileInput.value = ''; return; }
  const alt = escapeMdAlt(file.name.replace(/\.[^.]+$/, ''));

  if (DEMO) {
    const reader = new FileReader();
    reader.onload = () => insertMarkdownAtCursor(`![${alt}](${reader.result})`);
    reader.onerror = () => showSnackbar('读取图片失败');
    reader.readAsDataURL(file);
    imageFileInput.value = '';
    return;
  }

  const fd = new FormData();
  fd.append('file', file);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `${API_BASE}/api/admin/uploads`);
  xhr.withCredentials = true;
  uploadProgress.hidden = false;
  uploadProgressBar.style.width = '4%';
  xhr.upload.addEventListener('progress', (e) => {
    if (e.lengthComputable) uploadProgressBar.style.width = `${Math.max(6, Math.round((e.loaded / e.total) * 100))}%`;
  });
  xhr.addEventListener('load', () => {
    uploadProgress.hidden = true;
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch { /* keep null */ }
    if (xhr.status >= 200 && xhr.status < 300 && data?.url) {
      insertMarkdownAtCursor(`![${alt}](${data.url})`);
      showSnackbar('图片已插入（密文存储）');
    } else {
      showSnackbar(`上传失败：${data?.error || `HTTP ${xhr.status}`}`);
    }
  });
  xhr.addEventListener('error', () => { uploadProgress.hidden = true; showSnackbar('上传失败：网络错误'); });
  xhr.send(fd);
  imageFileInput.value = '';
});

/* ================================================================
   启动：设置加载 + 首次向导判定
   ================================================================ */
async function loadSiteAndAccent() {
  try {
    const s = DEMO
      ? loadDemoSettings()
      : await api('/api/admin/settings');
    siteDraft = {
      site_name: s.site_name,
      storage_mode: s.storage_mode,
      tg_bot_token_set: Boolean(s.tg_bot_token_set),
      tg_chat_id: s.tg_chat_id || '',
    };
    $('siteNameInput').value = s.site_name || '';
    $('tgChatIdInput').value = s.tg_chat_id || '';
    if (s.tg_bot_token_set) $('tgTokenInput').placeholder = `已保存（${s.tg_bot_token_hint || '••••••'}）`;
    const mode = s.storage_mode || 'disk';
    document.querySelector(`input[name="storageMode"][value="${mode}"]`)?.click();
    document.querySelector(`input[name="wizStorageMode"][value="${mode}"]`)?.click();
    setStoragePill(mode);
    syncStorageFields(mode);
    setAccentDraft(s.accent || '#0B57D0', { applyLive: false });
    applyAccentEverywhere(s.accent || '#0B57D0');
    initSite(undefined, s.site_name);
    document.title = `${s.site_name || '我的博客'} · 管理后台`;
    // 向导输入与摘要初始化
    $('wizSiteName').value = s.site_name || '';
    $('wizTgChat').value = s.tg_chat_id || '';
    return s;
  } catch (err) {
    console.warn('设置加载失败', err);
    return null;
  }
}

async function initSettingsWorkbench() {
  const s = await loadSiteAndAccent();
  await loadDomain();
  if (s && s.setup_completed === false) openWizard();
}

// enterApp 完成后加载设置工作台（此文件按顺序求值，boot 在文件尾部执行）
enterApp = async function () {
  setAuth('in');
  await refreshAll();
  await initSettingsWorkbench();
};

/* ================================================================
   v0.3：数据迁移（磁盘 ↔ Telegram）
   ================================================================ */
const migrationPill = $('migrationPill');
const migrationStatsEl = $('migrationStats');
const migrationProgress = $('migrationProgress');
const migrationBarFill = $('migrationBarFill');
const migrationStatusText = $('migrationStatusText');
const migrationJobsEl = $('migrationJobs');
const migrateToTgBtn = $('migrateToTgBtn');
const migrateToDiskBtn = $('migrateToDiskBtn');
const mirrorPostsBtn = $('mirrorPostsBtn');
let migrationPollTimer = null;

const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
};
const kindLabel = (kind) => ({
  media_to_tg: '媒体 磁盘 → TG',
  media_to_disk: '媒体 TG → 磁盘',
  posts_mirror: '文章镜像补齐 → TG',
}[kind] || kind);

async function loadMigrationStats() {
  if (!migrationStatsEl) return;
  if (DEMO) {
    $('statDiskMedia').textContent = '12';
    $('statTgMedia').textContent = '0';
    $('statPostMirror').textContent = '4 / 4';
    $('statCache').textContent = '0 B';
    migrationPill.textContent = '磁盘';
    return;
  }
  try {
    const s = await api('/api/admin/storage/stats');
    $('statDiskMedia').textContent = String(s.disk_media);
    $('statTgMedia').textContent = String(s.tg_media);
    $('statPostMirror').textContent = `${s.posts_synced} / ${s.posts}`;
    $('statCache').textContent = fmtBytes(s.cache_bytes);
    migrationPill.textContent = s.storage_mode === 'telegram' ? 'Telegram' : '磁盘';
    const disabled = !s.tg_configured;
    [migrateToTgBtn, mirrorPostsBtn].forEach((btn) => { if (btn) btn.disabled = disabled; });
    if (disabled) migrationPill.title = 'Telegram 未配置：请先在「图片与正文存储」里配置 Bot Token 与 Chat ID';
  } catch (err) {
    console.warn('存储概览加载失败', err);
  }
}

async function loadMigrationJobs() {
  if (!migrationJobsEl) return [];
  if (DEMO) { migrationJobsEl.innerHTML = ''; return []; }
  try {
    const { jobs } = await api('/api/admin/storage/jobs');
    migrationJobsEl.innerHTML = (jobs || []).slice(0, 5).map((j) => {
      const pct = j.total > 0 ? Math.round((100 * (j.done + j.failed)) / j.total) : (j.status === 'done' ? 100 : 0);
      const statusLabel = { running: '运行中', done: '已完成', failed: '有失败项' }[j.status] || j.status;
      const statusClass = j.status === 'done' ? 'ok' : j.status === 'failed' ? 'err' : 'run';
      return `<li class="migration-job">
        <span class="migration-job-kind">${escapeHtml(kindLabel(j.kind))}</span>
        <span class="migration-job-status ${statusClass}">${escapeHtml(statusLabel)} · ${j.done}/${j.total}${j.failed ? `（失败 ${j.failed}）` : ''} · ${pct}%</span>
        ${j.last_error ? `<span class="migration-job-error" title="${escapeHtml(j.last_error)}">${escapeHtml(j.last_error)}</span>` : ''}
      </li>`;
    }).join('');
    return jobs || [];
  } catch (err) {
    console.warn('迁移任务列表加载失败', err);
    return [];
  }
}

async function refreshMigrationView() {
  await Promise.all([loadMigrationStats(), loadMigrationJobs()]);
}

async function startMigration(kind) {
  if (DEMO) { showSnackbar('预览模式：迁移只在真实部署的后台可用'); return; }
  const totals = { media_to_tg: '把磁盘上的所有媒体密文上传到 Telegram', media_to_disk: '把 Telegram 上的所有媒体密文取回磁盘', posts_mirror: '把未镜像到 Telegram 的文章密文上传' };
  const ok = await confirmDialog({
    title: '确认开始迁移',
    message: `${totals[kind] || kind}？`,
    confirmText: '开始迁移',
    danger: false,
  });
  if (!ok) return;
  [migrateToTgBtn, migrateToDiskBtn, mirrorPostsBtn].forEach((b) => { if (b) b.disabled = true; });
  try {
    const { job_id, total } = await api('/api/admin/storage/migrate', { method: 'POST', body: { kind } });
    migrationProgress.hidden = false;
    migrationStatusText.textContent = `任务 #${job_id} 已启动，共 ${total} 项…`;
    pollMigration(job_id);
  } catch (err) {
    showSnackbar(`无法启动迁移：${err.message}`);
    [migrateToTgBtn, migrateToDiskBtn, mirrorPostsBtn].forEach((b) => { if (b) b.disabled = false; });
    await loadMigrationStats();
  }
}

function pollMigration(jobId) {
  clearInterval(migrationPollTimer);
  migrationPollTimer = setInterval(async () => {
    try {
      const { jobs } = await api('/api/admin/storage/jobs');
      const job = (jobs || []).find((j) => j.id === jobId);
      if (!job) return;
      const processed = job.done + job.failed;
      const pct = job.total > 0 ? Math.round((100 * processed) / job.total) : 100;
      migrationBarFill.style.width = `${pct}%`;
      migrationStatusText.textContent = `${kindLabel(job.kind)} · ${processed}/${job.total}${job.failed ? `（失败 ${job.failed}）` : ''}`;
      if (job.status !== 'running') {
        clearInterval(migrationPollTimer);
        migrationStatusText.textContent = job.status === 'done'
          ? `完成：${job.done} 项迁移成功`
          : `结束：${job.done} 成功，${job.failed} 失败${job.last_error ? `（${job.last_error}）` : ''}`;
        showSnackbar(job.status === 'done' ? '迁移完成 ✅' : '迁移完成，但有失败项');
        [migrateToTgBtn, migrateToDiskBtn, mirrorPostsBtn].forEach((b) => { if (b) b.disabled = false; });
        await refreshMigrationView();
      }
    } catch (err) {
      console.warn('轮询迁移进度失败', err);
    }
  }, 2000);
}

migrateToTgBtn?.addEventListener('click', () => startMigration('media_to_tg'));
migrateToDiskBtn?.addEventListener('click', () => startMigration('media_to_disk'));
mirrorPostsBtn?.addEventListener('click', () => startMigration('posts_mirror'));

/* 设置页显示时刷新迁移概览（覆盖原 enterApp 包装） */
const _origEnterApp = enterApp;
enterApp = async function () {
  await _origEnterApp();
  await refreshMigrationView();
};
