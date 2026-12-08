/**
 * 管理员面板 · 数据迁移（磁盘 ↔ Telegram，v0.3）
 */

import { api, escapeHtml } from '../../shared/api.js';
import { showSnackbar, confirmDialog } from '../../shared/ui.js';
import { DEMO, $ } from './context.js';

/* ================================================================
   数据迁移（磁盘 ↔ Telegram）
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

export async function refreshMigrationView() {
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