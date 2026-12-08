/**
 * 安全密钥 / 通行密钥（WebAuthn / FIDO2）
 *
 * 登录页：「安全密钥登录」按钮 → navigator.credentials.get → 免密码进入
 * 设置页：注册新的密钥（navigator.credentials.create）、列出、删除
 * 手机（Face ID / Touch ID）、电脑（Windows Hello / 指纹）、硬件密钥（YubiKey）都支持。
 *
 * 二进制字段与服务端之间统一用 base64url（无填充）传输。
 */

import { api, escapeHtml } from '../../shared/api.js';
import { showSnackbar, confirmDialog } from '../../shared/ui.js';
import { DEMO, $ } from './context.js';

/* ---------- base64url 工具 ---------- */

function b64uEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const CHUNK = 0x2000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** 服务器 options → 浏览器可用的 options（二进制字段转 ArrayBuffer） */
function optionsToBuffers(publicKey) {
  const opts = { ...publicKey };
  if (opts.challenge) opts.challenge = b64uDecode(opts.challenge);
  if (opts.user && typeof opts.user === 'object') {
    opts.user = { ...opts.user, id: b64uDecode(opts.user.id) };
  }
  for (const key of ['excludeCredentials', 'allowCredentials']) {
    if (Array.isArray(opts[key])) {
      opts[key] = opts[key].map((c) => ({ ...c, id: b64uDecode(c.id) }));
    }
  }
  return opts;
}

/** 浏览器凭据 → 服务器可反序列化的 JSON（二进制字段转 base64url） */
function credentialToJSON(cred) {
  const r = cred.response;
  const extensions = (cred.getClientExtensionResults && cred.getClientExtensionResults()) || {};
  // 注意：webauthn-rs 把 clientExtensionResults 声明为 extensions 的 serde alias，
  // 两个字段不能同时出现（否则报 duplicate field），这里只发浏览器原生的名字。
  const base = {
    id: cred.id,
    rawId: b64uEncode(cred.rawId),
    type: cred.type,
    clientExtensionResults: extensions,
  };
  if ('attestationObject' in r) {
    const response = {
      attestationObject: b64uEncode(r.attestationObject),
      clientDataJSON: b64uEncode(r.clientDataJSON),
    };
    if (typeof r.getTransports === 'function') response.transports = r.getTransports();
    return { ...base, response };
  }
  return {
    ...base,
    response: {
      authenticatorData: b64uEncode(r.authenticatorData),
      clientDataJSON: b64uEncode(r.clientDataJSON),
      signature: b64uEncode(r.signature),
      userHandle: r.userHandle ? b64uEncode(r.userHandle) : null,
    },
  };
}

export function passkeysSupported() {
  return Boolean(window.PublicKeyCredential
    && navigator.credentials
    && typeof navigator.credentials.create === 'function'
    && typeof navigator.credentials.get === 'function');
}

function isCancelError(err) {
  return err && /NotAllowedError|AbortError|SecurityError/.test(String(err.name || err.message || err));
}

/* ---------- 登录页：安全密钥登录 ---------- */

export function initPasskeyLogin(onEnterApp) {
  const btn = $('passkeyLoginBtn');
  if (!btn) return;

  if (!passkeysSupported()) {
    btn.hidden = true;
    return;
  }

  btn.addEventListener('click', async () => {
    if (DEMO) {
      showSnackbar('预览模式没有后端，无法体验安全密钥');
      return;
    }
    btn.classList.add('loading');
    btn.disabled = true;
    const originalLabel = btn.querySelector('.btn-label')?.textContent;
    try {
      const start = await api('/api/admin/passkeys/login/start', { method: 'POST' });
      const publicKey = optionsToBuffers(start.publicKey);
      const cred = await navigator.credentials.get({ publicKey });
      if (!cred) throw new Error('安全密钥没有返回凭据');
      await api('/api/admin/passkeys/login/finish', {
        method: 'POST',
        body: { id: start.id, credential: credentialToJSON(cred) },
      });
      await onEnterApp();
      showSnackbar('已用安全密钥登录');
    } catch (err) {
      if (isCancelError(err)) {
        showSnackbar('已取消安全密钥验证');
      } else {
        showSnackbar(`安全密钥登录失败：${err?.message || '未知错误'}`);
      }
    } finally {
      btn.classList.remove('loading');
      btn.disabled = false;
      if (originalLabel) {
        const label = btn.querySelector('.btn-label');
        if (label) label.textContent = originalLabel;
      }
    }
  });
}

/* ---------- 设置页：注册 / 列出 / 删除 ---------- */

function renderPasskeyList(keys) {
  const list = $('passkeyList');
  if (!list) return;
  if (!keys.length) {
    list.innerHTML = '<li class="passkey-item passkey-item-empty muted small">还没有注册安全密钥，点下方按钮注册一枚（手机和电脑可以各注册一枚）</li>';
    return;
  }
  list.innerHTML = keys.map((k) => `
    <li class="passkey-item">
      <span class="passkey-item-icon" aria-hidden="true">🔑</span>
      <span class="passkey-item-main">
        <span class="passkey-item-label">${escapeHtml(k.label || '安全密钥')}</span>
        <span class="passkey-item-meta muted small">注册于 ${escapeHtml(formatTs(k.created_at))}</span>
      </span>
      <button type="button" class="btn btn-text btn-danger-text passkey-delete-btn" data-id="${escapeHtml(k.id)}" data-label="${escapeHtml(k.label || '安全密钥')}">删除</button>
    </li>`).join('');
}

function formatTs(ts) {
  const d = new Date(String(ts).replace(' ', 'T') + (String(ts).includes('Z') ? '' : 'Z'));
  if (Number.isNaN(d.getTime())) return String(ts);
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(d);
}

export async function refreshPasskeyList() {
  if (DEMO) {
    renderPasskeyList([]);
    return;
  }
  try {
    const res = await api('/api/admin/passkeys');
    renderPasskeyList(res?.keys || []);
  } catch (err) {
    console.warn('加载安全密钥列表失败：', err);
    renderPasskeyList([]);
  }
}

export function initPasskeySettings() {
  const card = $('passkeyCard');
  if (!card) return;
  const note = $('passkeySupportNote');
  const registerBtn = $('passkeyRegisterBtn');

  if (!passkeysSupported()) {
    if (note) note.hidden = false;
    if (registerBtn) registerBtn.disabled = true;
    renderPasskeyList([]);
    return;
  }

  registerBtn?.addEventListener('click', async () => {
    if (DEMO) {
      showSnackbar('预览模式没有后端，无法注册安全密钥');
      return;
    }
    const label = ($('passkeyLabelInput')?.value || '').trim();
    registerBtn.disabled = true;
    try {
      const start = await api('/api/admin/passkeys/register/start', { method: 'POST' });
      const publicKey = optionsToBuffers(start.publicKey);
      const cred = await navigator.credentials.create({ publicKey });
      if (!cred) throw new Error('安全密钥没有返回凭据');
      await api('/api/admin/passkeys/register/finish', {
        method: 'POST',
        body: { id: start.id, credential: credentialToJSON(cred), label: label || undefined },
      });
      if ($('passkeyLabelInput')) $('passkeyLabelInput').value = '';
      showSnackbar('安全密钥已注册，下次可以直接用它登录');
      await refreshPasskeyList();
    } catch (err) {
      if (isCancelError(err)) {
        showSnackbar('已取消注册');
      } else {
        showSnackbar(`注册失败：${err?.message || '未知错误'}`);
      }
    } finally {
      registerBtn.disabled = false;
    }
  });

  $('passkeyList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('.passkey-delete-btn');
    if (!btn) return;
    const id = btn.dataset.id;
    const label = btn.dataset.label || '安全密钥';
    const ok = await confirmDialog({
      title: `删除安全密钥「${label}」？`,
      message: '删除后这枚密钥将无法用于登录；不影响其它密钥和密码登录。删除后可以重新注册一枚。',
      confirmText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/admin/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showSnackbar('安全密钥已删除');
      await refreshPasskeyList();
    } catch (err) {
      showSnackbar(`删除失败：${err?.message || '未知错误'}`);
    }
  });

  refreshPasskeyList();
}
