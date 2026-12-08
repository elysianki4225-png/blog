/**
 * 管理员面板 · 登录 / 退出 / 会话态切换 / 首次进入引导（无密码通道）
 */

import { api } from '../../shared/api.js';
import { showSnackbar, confirmDialog } from '../../shared/ui.js';
import { DEMO, $, body } from './context.js';
import { initPasskeyLogin } from './passkeys.js';

export function setAuth(state) {
  body.dataset.auth = state;
  $('appView').hidden = state !== 'in';
  $('loginView').hidden = state === 'in';
}

/** 预览（DEMO）模式下的“不安全”演示状态：
 *  ① 选了「不设密码直接进入」→ true（横幅持续显示）
 *  ② 选了「自动生成密码」或手动设置后 → false */
let demoOpenInsecure = false;
export function getDemoInsecure() {
  return demoOpenInsecure;
}

const loginForm = $('loginForm');
const loginError = $('loginError');
const loginSubmitBtn = $('loginSubmitBtn');
const passwordInput = $('passwordInput');
const firstRunBlock = $('firstRunBlock');
const generatedDialog = $('generatedPasswordDialog');
const setPasswordModal = $('setPasswordModal');

function showLoginError(message) {
  loginError.textContent = message;
  loginError.hidden = false;
  loginError.classList.remove('shake');
  void loginError.offsetWidth; // 重置动画
  loginError.classList.add('shake');
}

export async function logout() {
  if (!DEMO) {
    try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* 忽略：本地直接退出 */ }
  }
  setAuth('out');
  showSnackbar('已退出登录');
}

/* ---------- 不安全横幅（未设密码时持续显示） ---------- */
export function setInsecureBanner(show) {
  const banner = $('insecureBanner');
  if (banner) banner.hidden = !show;
  const hint = $('passwordlessSettingsHint');
  if (hint) hint.hidden = !show;
  const inline = $('setPasswordInlineBtn');
  if (inline) inline.hidden = !show;
  const form = $('passwordForm');
  if (form) form.classList.toggle('is-passwordless', Boolean(show));
}

/** 设置密码模态（横幅 / 设置页 inline 按钮共用） */
function openSetPasswordModal() {
  const err = $('setPasswordError');
  if (err) err.hidden = true;
  const input = $('setPasswordInput');
  const confirm = $('setPasswordConfirmInput');
  if (input) input.value = '';
  if (confirm) confirm.value = '';
  setPasswordModal.hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => input?.focus(), 60);
}
function closeSetPasswordModal() {
  setPasswordModal.hidden = true;
  document.body.style.overflow = '';
}
function setSetPasswordError(message) {
  const err = $('setPasswordError');
  err.textContent = message;
  err.hidden = false;
  err.classList.remove('shake');
  void err.offsetWidth;
  err.classList.add('shake');
}

/** 调用登录（无密码通道下密码字段可以为空） */
async function loginWith(password) {
  if (!DEMO) {
    await api('/api/admin/login', { method: 'POST', body: { password } });
  }
  passwordInput.value = '';
}

/** 登录页：探测是否首次进入（无密码通道），决定展示双选项还是经典表单；
 *  预览（DEMO）模式固定展示双选项（与真实“全新安装首次进入”体验一致） */
async function bootstrapFirstRun() {
  if (DEMO) {
    if (firstRunBlock) firstRunBlock.hidden = false;
    loginForm.classList.add('login-form-collapsed');
    return;
  }
  try {
    const res = await api('/api/admin/first-run');
    const passwordless = Boolean(res?.passwordless);
    if (firstRunBlock) firstRunBlock.hidden = !passwordless;
    loginForm.classList.toggle('login-form-collapsed', passwordless);
    if (!passwordless) passwordInput.focus();
  } catch {
    // 探测失败不影响使用：退回经典密码表单（容错）
    if (firstRunBlock) firstRunBlock.hidden = true;
    loginForm.classList.remove('login-form-collapsed');
    passwordInput.focus();
  }
}

export function initAuth(onEnterApp) {
  $('togglePasswordBtn').addEventListener('click', () => {
    passwordInput.type = passwordInput.type === 'password' ? 'text' : 'password';
    passwordInput.focus();
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = passwordInput.value;
    if (!password && DEMO) {
      // 预览模式任意密码可进
    } else if (!password) {
      showLoginError('请输入密码，或在上方选择首次进入方式');
      return;
    }
    loginSubmitBtn.classList.add('loading');
    loginSubmitBtn.disabled = true;
    loginError.hidden = true;
    try {
      await loginWith(password);
      await onEnterApp();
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

  /* ---------- 首次进入双选项 ---------- */
  $('firstRunManualToggle')?.addEventListener('click', () => {
    if (firstRunBlock) firstRunBlock.hidden = true;
    loginForm.classList.remove('login-form-collapsed');
    passwordInput.focus();
  });

  // ① 不设密码直接进入：先明确确认风险
  $('firstRunOpenBtn')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '确认不设密码进入？',
      message: '之后任何能打开 /admin 的人都能管理整个博客（发文、删文、读配置、迁移存储）。进入后顶部会持续显示不安全提醒，可随时在「设置 → 修改密码」处补设密码。确定继续吗？',
      confirmText: '仍然进入（我知道风险）',
      danger: true,
    });
    if (!ok) return;
    if (DEMO) {
      demoOpenInsecure = true;
      await loginWith('');
      await onEnterApp();
      showSnackbar('演示模式：已进入（无密码模式）——横幅可在设置里补设密码后关闭');
      return;
    }
    try {
      await api('/api/admin/setup-first', { method: 'POST', body: { mode: 'open' } });
      await loginWith('');
      await onEnterApp();
      showSnackbar('已进入（无密码模式）—— 请尽快在设置里设置密码');
    } catch (err) {
      showSnackbar(`进入失败：${err.message || '未知错误'}`);
    }
  });

  // ② 自动生成密码：生成 → 展示一次 → 确认进入（DEMO 用演示密码，不请求后端）
  $('firstRunGenerateBtn')?.addEventListener('click', async () => {
    if (DEMO) {
      $('generatedPasswordValue').textContent = 'preview-only-demo-password-2026';
      generatedDialog.hidden = false;
      document.body.style.overflow = 'hidden';
      return;
    }
    try {
      const res = await api('/api/admin/setup-first', { method: 'POST', body: { mode: 'generate' } });
      const pw = res?.password || '';
      if (!pw) throw new Error('服务器未返回密码');
      $('generatedPasswordValue').textContent = pw;
      generatedDialog.hidden = false;
      document.body.style.overflow = 'hidden';
    } catch (err) {
      showSnackbar(`生成失败：${err.message || '未知错误'}`);
    }
  });
  $('copyGeneratedPasswordBtn')?.addEventListener('click', async () => {
    const pw = $('generatedPasswordValue').textContent.trim();
    try {
      await navigator.clipboard.writeText(pw);
      showSnackbar('密码已复制到剪贴板');
    } catch {
      const range = document.createRange();
      range.selectNodeContents($('generatedPasswordValue'));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      showSnackbar('已选中密码，请手动复制');
    }
  });
  $('generatedPasswordDoneBtn')?.addEventListener('click', async () => {
    const pw = $('generatedPasswordValue').textContent.trim();
    demoOpenInsecure = false;
    generatedDialog.hidden = true;
    document.body.style.overflow = '';
    try {
      await loginWith(pw);
      await onEnterApp();
      showSnackbar('已用生成的密码进入后台');
    } catch (err) {
      showSnackbar(`登录失败：${err.message || '请手动输入刚才的密码'}`);
    }
  });

  /* ---------- 设置密码模态（横幅 / 设置页复用） ---------- */
  $('setPasswordNowBtn')?.addEventListener('click', openSetPasswordModal);
  $('setPasswordInlineBtn')?.addEventListener('click', openSetPasswordModal);
  $('setPasswordCancelBtn')?.addEventListener('click', closeSetPasswordModal);
  setPasswordModal?.addEventListener('click', (e) => { if (e.target === setPasswordModal) closeSetPasswordModal(); });
  $('setPasswordToggleBtn')?.addEventListener('click', () => {
    const el = $('setPasswordInput');
    el.type = el.type === 'password' ? 'text' : 'password';
    el.focus();
  });
  $('setPasswordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('setPasswordInput');
    const confirm = $('setPasswordConfirmInput');
    const pw = input.value;
    if (pw.length < 8) { setSetPasswordError('密码至少需要 8 个字符'); return; }
    if (pw !== confirm.value) { setSetPasswordError('两次输入的密码不一致'); return; }
    $('setPasswordSubmitBtn').disabled = true;
    try {
      if (!DEMO) {
        await api('/api/admin/setup-first', { method: 'POST', body: { mode: 'set', password: pw } });
      }
      demoOpenInsecure = false;
      closeSetPasswordModal();
      setInsecureBanner(false);
      showSnackbar('管理员密码已设置，不安全横幅已关闭');
    } catch (err) {
      setSetPasswordError(err?.message || '保存失败，请重试');
    } finally {
      $('setPasswordSubmitBtn').disabled = false;
    }
  });

  $('logoutBtnMobile')?.addEventListener('click', logout);
  $('logoutBtnRail')?.addEventListener('click', logout);
  $('logoutBtnSettings')?.addEventListener('click', logout);

  // 安全密钥登录按钮（手机 / 电脑 / 硬件密钥）
  initPasskeyLogin(onEnterApp);

  bootstrapFirstRun();
}
