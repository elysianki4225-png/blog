/**
 * 管理员面板 · 首次设置向导（4 步）
 */

import { api } from '../../shared/api.js';
import { showSnackbar } from '../../shared/ui.js';
import { DEMO, $, saveDemoSettings } from './context.js';
import { accentDraft, setStoragePill, syncStorageFields } from './settings-state.js';

/* ================================================================
   首次设置向导（4 步）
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
export function openWizard() {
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