/**
 * 管理员面板 · 文章列表（过滤 + 搜索 + 服务端分页）
 */

import { api, escapeHtml } from '../../shared/api.js';
import { showSnackbar, confirmDialog } from '../../shared/ui.js';
import { DEMO, $, demoStore, debounce, statusChip, shortDate, bus } from './context.js';

/* ================================================================
   文章列表（过滤 + 搜索）
   ================================================================ */
export const listState = { all: [], filter: 'all', q: '', page: 1, perPage: 20, total: 0, totalPages: 1 };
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

export async function refreshPosts() {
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
    bus.dispatchEvent(new CustomEvent('admin:open-editor', { detail: { id } }));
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
