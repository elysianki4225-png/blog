/**
 * 管理员面板 · 设置总览（站点/主题色/存储/域名/密码）
 */

import { api, escapeHtml, API_BASE } from '../../shared/api.js';
import { showSnackbar, confirmDialog, initSite } from '../../shared/ui.js';
import {
  DEMO, $, loadDemoSettings, saveDemoSettings, DEMO_DOMAIN_DEFAULTS,
} from './context.js';
import {
  accentDraft, siteDraft, setSiteDraft, setAccentDraft, renderSwatches,
  setStoragePill, syncStorageFields, applyAccentEverywhere,
} from './settings-state.js';
import { openWizard } from './wizard.js';
import { initPasskeySettings } from './passkeys.js';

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
   设置：站点与主题色
   ================================================================ */

renderSwatches($('accentSwatches'), (hex) => setAccentDraft(hex));
renderSwatches($('wizAccentSwatches'), (hex) => setAccentDraft(hex));
for (const id of ['accentHex', 'wizAccentHex']) {
  $(id)?.addEventListener('change', (e) => setAccentDraft(e.target.value));
  $(id)?.addEventListener('input', (e) => { const n = normalizeHex(e.target.value); if (n) setAccentDraft(n); });
}
for (const id of ['accentCustom', 'wizAccentCustom']) {
  $(id)?.addEventListener('input', (e) => setAccentDraft(e.target.value));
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
/* ================================================================
   设置：存储（磁盘 / Telegram）
   ================================================================ */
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
      setSiteDraft({ ...siteDraft, storage_mode: saved.storage_mode, tg_chat_id: saved.tg_chat_id, tg_bot_token_set: saved.tg_bot_token_set });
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

function syncStorageModeNote(mode) {
  const note = $('storageModeNote');
  if (!note) return;
  if (mode === 'telegram') {
    note.innerHTML = 'Telegram 模式：<strong>图片 / 视频密文全部存 TG</strong>，本机磁盘只留 <code>blog.db</code> 索引、配置与受限的密文缓存（默认 ≈ 磁盘总量的 5%，16MB–1GB，<code>BLOG_CACHE_MAX_MB</code> 可覆盖）。上传超限：图片 ＞ 8MB、视频 ＞ 19MB 会被<strong>拦下并询问</strong>；图片可压缩时会先问「要不要压缩」。上游读取上限 20MB。';
  } else {
    note.innerHTML = '磁盘模式：密文直接落 <code>/var/lib/blog/uploads/</code>，不依赖外部服务。图片 ≤ 8MB、视频 ≤ 19MB；超限同样会<strong>拦下并询问</strong>（图片可选自动压缩）。';
  }
}
for (const input of document.querySelectorAll('input[name="storageMode"]')) {
  input.addEventListener('change', () => syncStorageModeNote(input.value));
}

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
export async function loadDomain() {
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
   设置：个人资料（名字 / 简介 / 头像，抽屉展示）
   ================================================================ */
const DEFAULT_PROFILE_BIO = '这个博主很懒，什么都没写';

function profileEls() {
  return {
    name: $('profileNameInput'), bio: $('profileBioInput'), url: $('profileAvatarUrl'),
    preview: $('profileAvatarPreview'), previewName: $('profilePreviewName'),
    previewBio: $('profilePreviewBio'), pill: $('profilePill'), err: $('profileError'),
  };
}

function profileValues() {
  const { name, bio, url } = profileEls();
  return { name: name?.value.trim() || '', bio: bio?.value.trim() || '', url: url?.value.trim() || '' };
}

function avatarLetter(displayName) {
  return (displayName.charAt(0) || '博').toUpperCase();
}

function setPreviewAvatar(el, url, letter, name) {
  el.classList.remove('is-img');
  el.textContent = '';
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = name;
    img.onerror = () => { el.classList.remove('is-img'); el.textContent = letter; };
    el.classList.add('is-img');
    el.appendChild(img);
  } else {
    el.textContent = letter;
  }
}

function refreshProfilePreview() {
  const { preview, previewName, previewBio, pill } = profileEls();
  if (!preview) return;
  const { name, bio, url } = profileValues();
  const displayName = name || siteDraft.site_name || '我的博客';
  previewName.textContent = displayName;
  previewBio.textContent = bio || DEFAULT_PROFILE_BIO;
  setPreviewAvatar(preview, url, avatarLetter(displayName), displayName);
  pill.textContent = (name || bio || url) ? '自定义' : '默认';
}

for (const id of ['profileNameInput', 'profileBioInput', 'profileAvatarUrl']) {
  $(id)?.addEventListener('input', refreshProfilePreview);
}

$('profileAvatarClear')?.addEventListener('click', () => {
  $('profileAvatarUrl').value = '';
  refreshProfilePreview();
});

$('profileAvatarPick')?.addEventListener('click', () => {
  if (DEMO) { showSnackbar('预览模式不支持上传，可直接填图片 URL'); return; }
  $('profileAvatarFile')?.click();
});

$('profileAvatarFile')?.addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = ''; // 允许重复选择同一文件
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await fetch(`${API_BASE}/api/admin/uploads`, {
      method: 'POST', credentials: 'same-origin', body: fd,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.url) {
      throw new Error((data && data.error) || `上传失败（${res.status}）`);
    }
    $('profileAvatarUrl').value = data.url;
    refreshProfilePreview();
    showSnackbar('头像已上传（点「保存个人资料」生效）');
  } catch (err) {
    showSnackbar(`头像上传失败：${err.message}`);
  }
});

function showProfileError(msg) {
  const { err } = profileEls();
  if (!err) return;
  if (msg) { err.hidden = false; err.textContent = msg; } else { err.hidden = true; err.textContent = ''; }
}

$('profileSaveBtn')?.addEventListener('click', async () => {
  const { name, bio, url } = profileValues();
  if (name.length > 40) { showProfileError('名字最多 40 个字符'); return; }
  if (bio.length > 140) { showProfileError('简介最多 140 个字符'); return; }
  if (url && !(/^https?:\/\//i.test(url) || url.startsWith('/api/media/'))) {
    showProfileError('头像只支持 https?:// 外链或 /api/media/ 内部路径（或清空）');
    return;
  }
  try {
    if (DEMO) {
      saveDemoSettings({ profile_name: name, profile_bio: bio, profile_avatar_url: url });
    } else {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: { profile_name: name, profile_bio: bio, profile_avatar_url: url },
      });
    }
    showProfileError(null);
    refreshProfilePreview();
    showSnackbar('个人资料已保存');
  } catch (err) {
    showProfileError(`保存失败：${err.message}`);
  }
});

/* ================================================================
   设置：社交链接（GitHub / Telegram / 邮箱 / QQ）
   ================================================================ */
const SOCIAL_KEYS = ['github', 'telegram', 'email', 'qq'];

function socialEls(key) {
  const cap = key.charAt(0).toUpperCase() + key.slice(1);
  return { on: $(`social${cap}On`), url: $(`social${cap}Url`) };
}

/** 与后端一致的前端预校验：白名单协议；裸邮箱放行 */
function socialHrefOk(key, v) {
  if (key === 'email' && !v.includes('://')) return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
  return /^(https?|mailto|tencent|tg):\/\//i.test(v) || /^mailto:/i.test(v);
}

function fillSocials(socials) {
  const src = socials && typeof socials === 'object' ? socials : {};
  for (const key of SOCIAL_KEYS) {
    const { on, url } = socialEls(key);
    const item = src[key] || {};
    if (on) on.checked = Boolean(item.on);
    if (url) url.value = item.url || '';
  }
}

$('socialSaveBtn')?.addEventListener('click', async () => {
  const errEl = $('socialError');
  const hideError = () => { if (errEl) { errEl.hidden = true; errEl.textContent = ''; } };
  const showError = (msg) => { if (errEl) { errEl.hidden = false; errEl.textContent = msg; } };

  const urls = {}, ons = {};
  for (const key of SOCIAL_KEYS) {
    const { on, url } = socialEls(key);
    urls[key] = (url?.value || '').trim();
    ons[key] = Boolean(on?.checked);
  }
  for (const key of SOCIAL_KEYS) {
    const v = urls[key];
    if (!v) continue; // 空地址 = 清除
    if ([...v].length > 300) { showError('社交链接最多 300 个字符'); return; }
    if (!socialHrefOk(key, v)) {
      const hint = key === 'email'
        ? '邮箱：直接填 hello@example.com，或以 mailto: 开头'
        : '只支持 http(s)://、mailto:、tencent://、tg:// 协议';
      showError(`第 ${SOCIAL_KEYS.indexOf(key) + 1} 项（${{ github: 'GitHub', telegram: 'Telegram', email: '邮箱', qq: 'QQ' }[key]}）地址无效：${hint}`);
      return;
    }
  }

  const body = {};
  for (const key of SOCIAL_KEYS) {
    body[`social_${key}_url`] = urls[key];
    body[`social_${key}_on`] = ons[key];
  }
  try {
    if (DEMO) {
      saveDemoSettings({
        socials: Object.fromEntries(SOCIAL_KEYS.map((k) => [k, { url: urls[k], on: ons[k] }])),
      });
    } else {
      await api('/api/admin/settings', { method: 'PUT', body });
    }
    hideError();
    showSnackbar('社交链接已保存');
  } catch (err) {
    showError(`保存失败：${err.message}`);
  }
});

/* ================================================================
   设置：Telegram 代理（直连 / SOCKS5 / HTTP / Xray）+ 法律免责声明
   ================================================================ */
const TG_PROXY_DISMISS_KEY = 'tg-proxy-nag-dismissed-until';
const TG_PROXY_DISMISS_MS = 7 * 24 * 3600 * 1000;
const tgProxyEls = () => ({
  pill: $('tgProxyPill'), net: $('tgNetBadge'), direct: $('tgDirectBadge'), proxy: $('tgProxyBadge'),
  banner: $('tgProxyBanner'), why: $('tgProxyBannerWhy'), err: $('tgProxyError'),
  urlRow: $('tgProxyUrlRow'), saveRow: $('tgProxySaveRow'), xrayRow: $('tgXrayRow'),
  url: $('tgProxyUrlInput'),
  xrayPill: $('xrayStatePill'), xrayUpstream: $('xrayUpstreamInput'), xrayDisclaimer: $('xrayDisclaimerCheck'),
  xrayInstall: $('xrayInstallBtn'), xrayUninstall: $('xrayUninstallBtn'), xrayNote: $('xrayResultNote'),
});
const proxyModeNow = () => document.querySelector('input[name="tgProxyMode"]:checked')?.value || 'none';

function showTgProxyError(msg) {
  const { err } = tgProxyEls();
  if (!err) return;
  if (msg) { err.hidden = false; err.textContent = msg; } else { err.hidden = true; err.textContent = ''; }
}

function maskProxyUrl(u) {
  try {
    const url = new URL(u);
    const auth = url.username ? '***:***@' : '';
    return `${url.protocol}//${auth}${url.hostname}${url.port ? `:${url.port}` : ''}`;
  } catch { return u; }
}

function syncProxyRows() {
  const mode = proxyModeNow();
  const e = tgProxyEls();
  e.urlRow.hidden = !(mode === 'socks5' || mode === 'http');
  e.saveRow.hidden = !(mode === 'socks5' || mode === 'http');
  e.xrayRow.hidden = mode !== 'xray';
}

function renderProxyStatus(status, probe) {
  const e = tgProxyEls();
  const p = status?.proxy || { mode: 'none' };
  // 1) 服务器环境徽章
  const net = status?.network || 'unknown';
  e.net.textContent = net === 'cn' ? '中国大陆' : net === 'intl' ? '境外' : '未知';
  e.net.className = `tg-badge ${net === 'cn' ? 'bad' : net === 'intl' ? 'ok' : 'warn'}`;
  // 2) 直连徽章（优先现场探测，其次部署时探测）
  let directText, directCls;
  if (probe && typeof probe.direct_ok === 'boolean') {
    directText = probe.direct_ok ? '可达' : '不通';
    directCls = probe.direct_ok ? 'ok' : 'bad';
  } else if (status?.direct_env === 'ok') { directText = '可达（部署时）'; directCls = 'ok'; }
  else if (status?.direct_env === 'fail') { directText = '不通（部署时）'; directCls = 'bad'; }
  else { directText = '未知（点“重新检测”）'; directCls = 'warn'; }
  e.direct.textContent = directText;
  e.direct.className = `tg-badge ${directCls}`;
  // 3) 代理徽章
  const modeLabel = { none: '直连', socks5: 'SOCKS5', http: 'HTTP(S)', xray: 'Xray' }[p.mode] || p.mode;
  e.proxy.textContent = p.mode === 'none' ? '直连' : `${modeLabel} · ${maskProxyUrl(p.url || '')}`;
  e.proxy.className = `tg-badge ${p.mode === 'none' ? '' : 'ok'}`;
  e.pill.textContent = p.mode === 'none' ? '直连' : `代理：${modeLabel}`;
  // 4) 提醒横幅（仅检测到境内/直连不通 + 未配置代理 + 未点过“不再提醒”）
  const dismissed = Number(localStorage.getItem(TG_PROXY_DISMISS_KEY) || 0) > Date.now();
  const whyCn = net === 'cn';
  const whyFail = probe ? probe.direct_ok === false : status?.direct_env === 'fail';
  e.banner.hidden = !((whyCn || whyFail) && p.mode === 'none' && !dismissed);
  e.why.textContent = whyCn ? '服务器位于中国大陆' : 'TG 直连不通';
  // 5) Xray 状态
  const installed = Boolean(status?.xray?.installed);
  const useXray = p.mode === 'xray';
  e.xrayPill.textContent = installed ? (useXray ? '已安装 · 使用中' : '已安装') : '未安装';
  e.xrayUninstall.hidden = !installed;
  e.xrayInstall.hidden = installed;
  // 6) 同步单选与输入行
  for (const r of document.querySelectorAll('input[name="tgProxyMode"]')) r.checked = r.value === p.mode;
  if ((p.mode === 'socks5' || p.mode === 'http') && p.url) e.url.value = p.url;
  syncProxyRows();
}

async function refreshTgProxy() {
  const e = tgProxyEls();
  if (DEMO) {
    e.net.textContent = '预览模式'; e.net.className = 'tg-badge warn';
    e.direct.textContent = '预览模式'; e.direct.className = 'tg-badge warn';
    e.proxy.textContent = '预览模式'; e.proxy.className = 'tg-badge warn';
    return;
  }
  try {
    const status = await api('/api/admin/tg-proxy');
    let probe = null;
    try { probe = await api('/api/admin/tg-proxy/probe', { method: 'POST', body: {} }); } catch { /* 探测失败不致命 */ }
    renderProxyStatus(status, probe);
    showTgProxyError(null);
  } catch (err) {
    showTgProxyError(`代理状态获取失败：${err.message}`);
  }
}

for (const r of document.querySelectorAll('input[name="tgProxyMode"]')) {
  r.addEventListener('change', () => { syncProxyRows(); showTgProxyError(null); });
}

$('tgProxyProbeBtn')?.addEventListener('click', async () => {
  if (DEMO) return;
  const btn = $('tgProxyProbeBtn');
  btn.disabled = true;
  try {
    const status = await api('/api/admin/tg-proxy');
    const probe = await api('/api/admin/tg-proxy/probe', { method: 'POST', body: {} });
    renderProxyStatus(status, probe);
    showSnackbar('检测完成');
  } catch (err) {
    showTgProxyError(`检测失败：${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('tgProxySaveBtn')?.addEventListener('click', async () => {
  if (DEMO) { showSnackbar('预览模式不支持保存代理'); return; }
  const e = tgProxyEls();
  const mode = proxyModeNow();
  const url = e.url.value.trim();
  try {
    const res = await api('/api/admin/tg-proxy', { method: 'PUT', body: { mode, url } });
    showTgProxyError(null);
    const viaTxt = res.proxy_ok === true ? '经代理探测 TG：可达 ✅' : res.proxy_ok === false ? '⚠️ 已保存，但经代理探测 TG 不通' : '已保存';
    showSnackbar(`代理已保存。${viaTxt}`);
    const status = await api('/api/admin/tg-proxy');
    renderProxyStatus(status, null);
  } catch (err) {
    showTgProxyError(`保存失败：${err.message}`);
  }
});

$('tgProxyBannerGo')?.addEventListener('click', () => {
  $('tgProxyBanner').hidden = true;
  $('tgProxyCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  ($('tgProxyUrlInput') || document.querySelector('input[name="tgProxyMode"]'))?.focus({ preventScroll: true });
});
$('tgProxyBannerDismiss')?.addEventListener('click', () => {
  try { localStorage.setItem(TG_PROXY_DISMISS_KEY, String(Date.now() + TG_PROXY_DISMISS_MS)); } catch { /* ignore */ }
  $('tgProxyBanner').hidden = true;
  showSnackbar('已不再提醒（7 天内有效）');
});

$('xrayInstallBtn')?.addEventListener('click', async () => {
  if (DEMO) { showSnackbar('预览模式不支持安装 Xray'); return; }
  const e = tgProxyEls();
  const uri = e.xrayUpstream.value.trim();
  if (!uri) { e.xrayNote.textContent = '请粘贴境外节点分享链接（vless:// 或 vmess://）'; return; }
  if (!e.xrayDisclaimer.checked) { e.xrayNote.textContent = '请先勾选法律免责声明'; return; }
  e.xrayInstall.disabled = true;
  e.xrayNote.textContent = '正在安装 Xray（下载 → 校验 → 启动，首次约 1–3 分钟，请勿关闭页面）……';
  try {
    const res = await api('/api/admin/xray/install', {
      method: 'POST',
      body: { upstreamUri: uri, disclaimerAccepted: true },
    });
    const viaTxt = res.proxy_ok === true ? '经本地代理探测 TG：可达 ✅' : '⚠️ 探测不通：节点可能失效或流量被识别';
    e.xrayNote.textContent = `已安装并启用${res.label ? `（${res.label}）` : ''}。${viaTxt}`;
    showSnackbar('Xray 已安装并启用');
    await refreshTgProxy();
  } catch (err) {
    e.xrayNote.textContent = `安装失败：${err.message}`;
  } finally {
    e.xrayInstall.disabled = false;
  }
});

$('xrayUninstallBtn')?.addEventListener('click', async () => {
  if (DEMO) { showSnackbar('预览模式不支持卸载 Xray'); return; }
  const ok = await confirmDialog({
    title: '卸载 Xray？',
    message: '将停用并删除 /usr/local/bin/xray、/usr/local/etc/xray/config.json 与 xray.service 单元；如果当前代理是 Xray，会一并切回直连。不影响其它配置。',
    confirmText: '卸载',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/admin/xray/uninstall', { method: 'POST', body: {} });
    showSnackbar('Xray 已卸载（TG 代理已切回直连）');
    await refreshTgProxy();
  } catch (err) {
    showSnackbar(`卸载失败：${err.message}`);
  }
});

/* ================================================================
   设置加载（loadSiteAndAccent）与首次向导判定
   ================================================================ */
export async function loadSiteAndAccent() {
  try {
    const s = DEMO
      ? loadDemoSettings()
      : await api('/api/admin/settings');
    setSiteDraft({
      site_name: s.site_name,
      storage_mode: s.storage_mode,
      tg_bot_token_set: Boolean(s.tg_bot_token_set),
      tg_chat_id: s.tg_chat_id || '',
    });
    $('siteNameInput').value = s.site_name || '';
    $('tgChatIdInput').value = s.tg_chat_id || '';
    if (s.tg_bot_token_set) $('tgTokenInput').placeholder = `已保存（${s.tg_bot_token_hint || '••••••'}）`;
    const mode = s.storage_mode || 'disk';
    document.querySelector(`input[name="storageMode"][value="${mode}"]`)?.click();
    document.querySelector(`input[name="wizStorageMode"][value="${mode}"]`)?.click();
    setStoragePill(mode);
    syncStorageFields(mode);
    syncStorageModeNote(mode);
    setAccentDraft(s.accent || '#0B57D0', { applyLive: false });
    applyAccentEverywhere(s.accent || '#0B57D0');
    fillSocials(s.socials);
    const setV = (id, v) => { const el = $(id); if (el) el.value = v || ''; };
    setV('profileNameInput', s.profile_name);
    setV('profileBioInput', s.profile_bio);
    setV('profileAvatarUrl', s.profile_avatar_url);
    refreshProfilePreview();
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

/** 设置工作台：加载设置 + 域名 + 安全密钥；未完成初始化时打开首次设置向导 */
export async function initSettingsWorkbench() {
  initPasskeySettings();
  refreshTgProxy();
  const s = await loadSiteAndAccent();
  await loadDomain();
  if (s && s.setup_completed === false) openWizard();
}
