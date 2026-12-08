/**
 * 管理员面板 · 登录 / 退出 / 会话态切换
 */

import { api } from '../../shared/api.js';
import { showSnackbar } from '../../shared/ui.js';
import { DEMO, $, body } from './context.js';

export function setAuth(state) {
  body.dataset.auth = state;
  $('appView').hidden = state !== 'in';
  $('loginView').hidden = state === 'in';
}

const loginForm = $('loginForm');
const loginError = $('loginError');
const loginSubmitBtn = $('loginSubmitBtn');
const passwordInput = $('passwordInput');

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

/** 绑定登录表单 / 退出按钮；登录成功后进入后台（onEnterApp 由入口注入） */
export function initAuth(onEnterApp) {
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

  $('logoutBtnMobile')?.addEventListener('click', logout);
  $('logoutBtnRail')?.addEventListener('click', logout);
  $('logoutBtnSettings')?.addEventListener('click', logout);
}
