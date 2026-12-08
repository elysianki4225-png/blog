/**
 * 管理员面板 · 数据迁移（磁盘 ↔ Telegram，v0.3.1）
 *
 * 流程：点开始 → 先 POST /storage/preflight 预检 → 展示待迁字节/跳过项/磁盘余量 →
 * 用户确认后才 POST /storage/migrate 启动；任务在后端后台跑，退出本页不中断；
 * 进度按「项 + 字节」双轨显示；可在任务边界取消。
 */

import { api, escapeHtml } from '../../shared/api.js';
import { showSnackbar } from '../../shared/ui.js';
import { DEMO, $ } from './context.js';

/* ================================================================
   数据迁移（磁盘 ↔ Telegram）
   ================================================================ */
const migrationPill = $('migrationPill');
const migrationStatsEl = $('migrationStats');
const migrationProgress = $('migrationProgress');
const migrationBarFill = $('migrationBarFill');
const migrationStatusText = $('migrationStatusText');
const migrationBytes = $('migrationBytes');
const migrationCancelBtn = $('migrationCancelBtn');
const migrationJobsEl = $('migrationJobs');
const migrateToTgBtn = $('migrateToTgBtn');
const migrateToDiskBtn = $('migrateToDiskBtn');
const mirrorPostsBtn = $('mirrorPostsBtn');
let migrationPollTimer = null;
let currentJobId = null;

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
    if ($('statCacheCap')) $('statCacheCap').textContent = '自动';
    if ($('statDiskFree')) $('statDiskFree').textContent = '—';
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
    const freeEl = $('statDiskFree');
    if (freeEl) {
      freeEl.textContent = s.disk_free_bytes != null
        ? (s.disk_total_bytes != null ? `${fmtBytes(s.disk_free_bytes)} / ${fmtBytes(s.disk_total_bytes)}` : fmtBytes(s.disk_free_bytes))
        : '无法检测';
      freeEl.title = '自动探测（df -B1），不绑定固定容量';
    }
    const capEl = $('statCacheCap');
    if (capEl && s.cache_cap_bytes) capEl.textContent = fmtBytes(s.cache_cap_bytes);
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
      const processed = (j.done || 0) + (j.failed || 0) + (j.skipped || 0);
      const pct = j.total > 0 ? Math.round((100 * processed) / j.total) : (j.status === 'done' ? 100 : 0);
      const statusLabel = { running: '运行中', done: '已完成', failed: '有失败项', cancelled: '已取消' }[j.status] || j.status;
      const statusClass = j.status === 'done' ? 'ok' : (j.status === 'failed' ? 'err' : (j.status === 'cancelled' ? 'err' : 'run'));
      const bytes = (j.bytes_done != null && j.bytes_total != null)
        ? ` · ${fmtBytes(j.bytes_done)} / ${fmtBytes(j.bytes_total)}` : '';
      return `<li class="migration-job">
        <span class="migration-job-kind">${escapeHtml(kindLabel(j.kind))}</span>
        <span class="migration-job-status ${statusClass}">${escapeHtml(statusLabel)} · ${processed}/${j.total}${j.failed ? `（失败 ${j.failed}）` : ''}${j.skipped ? `（跳过 ${j.skipped}）` : ''}${bytes} · ${pct}%</span>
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
  const [, jobs] = await Promise.all([loadMigrationStats(), loadMigrationJobs()]);
  // 断线重连：有任务仍在后台运行时恢复进度条与取消按钮（退出本页不会中断任务）
  const running = (jobs || []).find((j) => j.status === 'running');
  if (running && !currentJobId) {
    currentJobId = running.id;
    migrationProgress.hidden = false;
    if (migrationCancelBtn) migrationCancelBtn.hidden = false;
    const processed = (running.done || 0) + (running.failed || 0) + (running.skipped || 0);
    const pct = running.total > 0 ? Math.round((100 * processed) / running.total) : 0;
    migrationBarFill.style.width = `${pct}%`;
    migrationStatusText.textContent = `${kindLabel(running.kind)} · ${processed}/${running.total} 正在进行（后台运行，退出本页不中断）`;
    if (migrationBytes && running.bytes_total != null) {
      migrationBytes.textContent = `${fmtBytes(running.bytes_done)} / ${fmtBytes(running.bytes_total)} 已处理`;
    }
    pollMigration(running.id);
  }
}

/** 预检确认弹窗：展示待迁字节 / 跳过项 / 磁盘余量 / 不迁移范围；返回 Promise<boolean> */
function preflightDialog(pf, kind) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    const skippedHtml = (pf.skipped || []).slice(0, 8)
      .map((i) => `<li><code>${escapeHtml(i.id)}</code> · ${fmtBytes(i.size)} —— ${escapeHtml(i.reason)}</li>`)
      .join('');
    const messagesHtml = (pf.messages || []).map((m) => `<li>${escapeHtml(m)}</li>`).join('');
    const excludesHtml = (pf.excludes || []).map((m) => `<li>${escapeHtml(m)}</li>`).join('');
    const diskRow = pf.disk_needed_bytes != null
      ? `<div class="preflight-row"><span>需要 / 探测到的空间</span><strong>${fmtBytes(pf.disk_needed_bytes + (pf.disk_reserve_bytes ?? 512 * 1024 * 1024))} / 剩余 ${pf.disk_free_bytes != null ? fmtBytes(pf.disk_free_bytes) : '未知'}${pf.disk_total_bytes != null ? `（共 ${fmtBytes(pf.disk_total_bytes)}）` : ''}</strong></div>`
      : (pf.disk_free_bytes != null ? `<div class="preflight-row"><span>磁盘（自动探测）</span><strong>剩余 ${fmtBytes(pf.disk_free_bytes)}${pf.disk_total_bytes != null ? ` / 共 ${fmtBytes(pf.disk_total_bytes)}` : ''}</strong></div>` : '<div class="preflight-row"><span>磁盘</span><strong>无法自动检测（df 不可用）</strong></div>');
    backdrop.innerHTML = `
      <div class="modal preflight-modal" role="dialog" aria-modal="true" aria-label="迁移预检">
        <h3>迁移前预检</h3>
        <div class="preflight-row"><span>任务</span><strong>${escapeHtml(kindLabel(kind))}</strong></div>
        <div class="preflight-row"><span>待迁</span><strong>${pf.eligible_items} / ${pf.total_items} 项 · ${fmtBytes(pf.eligible_bytes)}</strong></div>
        ${pf.skipped_items ? `<div class="preflight-row warn"><span>将跳过</span><strong>${pf.skipped_items} 项 · ${fmtBytes(pf.skipped_bytes)}</strong></div>` : ''}
        ${diskRow}
        <ul class="preflight-list">${messagesHtml}</ul>
        ${skippedHtml ? `<details class="preflight-skipped" open><summary>跳过的文件（${pf.skipped_items}）</summary><ul>${skippedHtml}</ul></details>` : ''}
        <details class="preflight-excludes"><summary>该方向不迁移什么</summary><ul>${excludesHtml}</ul></details>
        <p class="muted small">任务在服务器后台运行，退出本页不会中断；重新打开可以看到进度或取消。</p>
        <div class="modal-actions">
          <button class="btn btn-text" data-act="cancel">返回</button>
          <button class="btn ${pf.ok_to_proceed ? 'btn-filled' : 'btn-text'}" data-act="ok" ${pf.ok_to_proceed ? '' : 'disabled'}>${pf.ok_to_proceed ? '开始迁移' : '预检未通过'}</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    const close = (result) => {
      backdrop.classList.remove('open');
      setTimeout(() => backdrop.remove(), 200);
      resolve(result);
    };
    backdrop.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
    backdrop.querySelector('[data-act="ok"]').addEventListener('click', () => { if (pf.ok_to_proceed) close(true); });
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(false); });
  });
}

async function startMigration(kind) {
  if (DEMO) { showSnackbar('预览模式：迁移只在真实部署的后台可用'); return; }
  let pf;
  try {
    pf = await api('/api/admin/storage/preflight', { method: 'POST', body: { kind } });
  } catch (err) {
    showSnackbar(err?.status === 409 ? '已有迁移任务在运行，请等待其完成或先取消' : `预检失败：${err.message}`);
    return;
  }
  const ok = await preflightDialog(pf, kind);
  if (!ok) return;
  [migrateToTgBtn, migrateToDiskBtn, mirrorPostsBtn].forEach((b) => { if (b) b.disabled = true; });
  try {
    const { job_id, total } = await api('/api/admin/storage/migrate', { method: 'POST', body: { kind } });
    currentJobId = job_id;
    migrationProgress.hidden = false;
    if (migrationCancelBtn) migrationCancelBtn.hidden = false;
    migrationStatusText.textContent = `任务 #${job_id} 已启动，共 ${total} 项…（后台运行中，退出本页不中断）`;
    pollMigration(job_id);
  } catch (err) {
    showSnackbar(`无法启动迁移：${err.message}`);
    [migrateToTgBtn, migrateToDiskBtn, mirrorPostsBtn].forEach((b) => { if (b) b.disabled = false; });
    await loadMigrationStats();
  }
}

function pollMigration(jobId) {
  clearInterval(migrationPollTimer);
  currentJobId = jobId;
  migrationPollTimer = setInterval(async () => {
    try {
      const { jobs } = await api('/api/admin/storage/jobs');
      const job = (jobs || []).find((j) => j.id === jobId);
      if (!job) return;
      const processed = (job.done || 0) + (job.failed || 0) + (job.skipped || 0);
      const pct = job.total > 0 ? Math.round((100 * processed) / job.total) : 100;
      migrationBarFill.style.width = `${pct}%`;
      if (migrationBytes && job.bytes_total != null) {
        migrationBytes.textContent = `${fmtBytes(job.bytes_done)} / ${fmtBytes(job.bytes_total)} 已处理`;
      }
      migrationStatusText.textContent = `${kindLabel(job.kind)} · ${processed}/${job.total}${job.failed ? `（失败 ${job.failed}）` : ''}${job.skipped ? `（跳过 ${job.skipped}）` : ''}`;
      if (job.status !== 'running') {
        clearInterval(migrationPollTimer);
        currentJobId = null;
        if (migrationCancelBtn) migrationCancelBtn.hidden = true;
        const done = job.status === 'done';
        migrationStatusText.textContent = done
          ? `完成：${job.done} 项迁移成功${job.skipped ? `，跳过 ${job.skipped}` : ''}`
          : (job.status === 'cancelled'
            ? `已取消：${job.done} 项已完成${job.skipped ? `，跳过 ${job.skipped}` : ''}（可随时重新发起，已完成项不会重复迁移）`
            : `结束：${job.done} 成功，${job.failed} 失败${job.skipped ? `，跳过 ${job.skipped}` : ''}${job.last_error ? `（${job.last_error}）` : ''}`);
        showSnackbar(done ? '迁移完成 ✅' : job.status === 'cancelled' ? '任务已取消' : '迁移完成，但有失败项');
        [migrateToTgBtn, migrateToDiskBtn, mirrorPostsBtn].forEach((b) => { if (b) b.disabled = false; });
        await refreshMigrationView();
      }
    } catch (err) {
      console.warn('轮询迁移进度失败', err);
    }
  }, 2000);
}

async function cancelCurrentJob() {
  if (!currentJobId) return;
  try {
    await api(`/api/admin/storage/jobs/${currentJobId}/cancel`, { method: 'POST' });
    showSnackbar('已请求取消，任务会在当前文件处理完成后停止');
  } catch (err) {
    showSnackbar(`取消失败：${err.message}`);
  }
}

migrateToTgBtn?.addEventListener('click', () => startMigration('media_to_tg'));
migrateToDiskBtn?.addEventListener('click', () => startMigration('media_to_disk'));
mirrorPostsBtn?.addEventListener('click', () => startMigration('posts_mirror'));
migrationCancelBtn?.addEventListener('click', cancelCurrentJob);
