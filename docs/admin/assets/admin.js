/**
 * 管理员面板逻辑
 *
 * 预览模式（GitHub Pages / 后端不可达）：任何密码都能登录，
 * 增删改查只在内存里进行，刷新即还原 —— 仅用于界面验收。
 */

import {
  api, apiHealth, escapeHtml, formatDate,
} from '../../shared/api.js';
import {
  initTheme, toggleTheme, bindDrawer, showSnackbar, confirmDialog, initSite,
} from '../../shared/ui.js';
import { DEMO_POSTS } from '../../shared/demo-data.js';

initTheme();
const HEALTH = await apiHealth();
initSite(undefined, HEALTH?.site_name);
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
    const tags = new Set(demoPosts.flatMap((p) => p.tags)).size;
    return {
      total_posts: demoPosts.length,
      published,
      drafts: demoPosts.length - published,
      total_views: views,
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

async function loadPosts() {
  if (DEMO) return demoStore.listAll().map(demoStore.summaryOf);
  const { posts } = await api('/api/admin/posts');
  return posts;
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
const listState = { all: [], filter: 'all', q: '' };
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

function renderPostsTable() {
  const rows = filteredPosts();
  $('postsTotalLabel').textContent = String(listState.all.length);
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
    listState.all = await loadPosts();
    renderPostsTable();
  } catch (err) {
    console.error('文章列表加载失败', err);
    showSnackbar('文章列表加载失败');
  }
}

$('postsSearchInput').addEventListener('input', (e) => {
  listState.q = e.target.value.trim().toLowerCase();
  renderPostsTable();
});
$('postsFilterChips').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  listState.filter = btn.dataset.filter;
  document.querySelectorAll('#postsFilterChips .chip').forEach((c) => {
    const active = c === btn;
    c.classList.toggle('active', active);
    c.setAttribute('aria-selected', String(active));
  });
  renderPostsTable();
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
const fieldContent = $('fieldContent');
const fieldPublished = $('fieldPublished');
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
    } else {
      post = await api(`/api/admin/posts/${id}`);
    }
    editorState.editingId = id;
    editorState.slugTouched = true; // 编辑已有文章时不覆盖 slug
    fieldTitle.value = post.title;
    fieldSlug.value = post.slug;
    fieldTags.value = (post.tags || []).join(', ');
    fieldExcerpt.value = post.excerpt || '';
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
[fieldTags, fieldExcerpt, fieldContent].forEach((el) =>
  el.addEventListener('input', () => { setDirty(true); schedulePreview(); }));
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
    showSnackbar('密码已更新 ✓');
  } catch (err) {
    showSnackbar(err?.status === 400 ? '当前密码不正确' : `修改失败：${err.message}`);
  }
});

/* ================================================================
   启动
   ================================================================ */
async function refreshAll() {
  await Promise.all([refreshDashboard(), refreshPosts()]);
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
