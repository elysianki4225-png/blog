/**
 * 管理员面板 · 仪表盘
 */

import { api, escapeHtml } from '../../shared/api.js';
import { DEMO, $, demoStore, statusChip, shortDate } from './context.js';

async function loadStats() {
  if (DEMO) return demoStore.stats();
  return api('/api/admin/stats');
}

export async function refreshDashboard() {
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