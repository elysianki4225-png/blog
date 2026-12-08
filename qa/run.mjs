/**
 * jsdom 验收（集成模式）：启动 backend-node 真后端，前端 bundle 的 fetch 经 shim
 * 打到真实 API；夹具文章通过管理 API 预置。
 * 运行：node build.mjs && node run.mjs
 */
import { spawn } from 'child_process';
import { readFileSync, rmSync, mkdirSync } from 'fs';
import { JSDOM } from 'jsdom';
import path from 'path';
import { fileURLToPath } from 'url';

const QA_ROOT = path.dirname(fileURLToPath(import.meta.url));
const BLOG = path.join(QA_ROOT, '../docs/blog');
const ADMIN = path.join(QA_ROOT, '../docs/admin');
const PORT = 18110;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(QA_ROOT, '.tmp-data');

const results = [];
const ok = (name, cond) => { results.push([name, !!cond]); if (!cond) console.error('FAIL', name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================= 启动真后端 ================= */
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });
const server = spawn(process.execPath, ['--experimental-sqlite', path.join(QA_ROOT, '../backend-node/server.js')], {
  env: {
    ...process.env,
    BIND: `127.0.0.1:${PORT}`,
    UPLOAD_DIR: path.join(DATA, 'upload'),
    DATABASE_URL: `sqlite:${path.join(DATA, 'blog.db')}`,
    STATIC_DIR: path.join(QA_ROOT, '../docs'),
    PUBLIC_BASE_URL: BASE,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.stdout.write(`[srv] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[srv] ${d}`));
const shutdown = () => { try { server.kill('SIGKILL'); } catch { /* 已退出 */ } };
process.on('exit', shutdown);
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });

let up = false;
for (let i = 0; i < 80; i++) {
  try {
    const r = await fetch(`${BASE}/api/health`);
    if (r.ok) { up = true; break; }
  } catch { /* 还没起来 */ }
  await sleep(100);
}
if (!up) { console.error('后端启动超时'); process.exit(1); }

/* ================= 会话 cookie（node 侧夹具共用） ================= */
let cookie = '';
async function api(p, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  for (const c of res.headers.getSetCookie?.() || []) {
    const kv = c.split(';')[0];
    if (kv.startsWith('blog_admin=')) cookie = kv;
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(`${p} → ${res.status}: ${(data && data.error) || text}`);
  return data;
}

/* ================= 夹具：全新安装 → 登录 → 3 篇文章 ================= */
const { password } = await api('/api/admin/setup-first', { method: 'POST', body: { mode: 'generate' } });
await api('/api/admin/login', { method: 'POST', body: { password } });

const seeded = await api('/api/admin/posts?per_page=50');
for (const p of (seeded.posts || [])) {
  await api(`/api/admin/posts/${p.id}`, { method: 'DELETE' });
}

await api('/api/admin/posts', {
  method: 'POST',
  body: {
    slug: 'rust-notes', title: 'Rust 后端开发笔记', category: '后端开发',
    excerpt: '零成本抽象与内存安全。', tags: ['Rust', '后端'], published: true,
    content_md: '# Rust\n\n零成本抽象，编译期保证内存安全。\n\n```rust\nfn main() {}\n```',
  },
});
await api('/api/admin/posts', {
  method: 'POST',
  body: {
    slug: 'glass-morphism', title: '毛玻璃设计随笔', category: '设计随笔',
    excerpt: 'backdrop-filter 的取舍。', tags: ['设计', '前端'], published: true,
    content_md: '# 毛玻璃\n\nbackdrop-filter 的性能取舍。',
  },
});
await api('/api/admin/posts', {
  method: 'POST',
  body: {
    slug: 'weekly-report', title: '产品周报', category: '产品',
    excerpt: '本周进展汇总。', tags: ['产品'], published: true,
    content_md: '# 周报\n\n本周进展汇总。',
  },
});
// 浏览量：rust-notes 打 12 次（最热 = 浏览 + 点赞×5，需压过 glass 的 2 赞）
for (let i = 0; i < 12; i++) await api('/api/posts/rust-notes/view', { method: 'POST', body: {} });
// 点赞：glass-morphism 预置 2 赞（同 IP 30 天去重 → 用 XFF 伪造不同来源）
await api('/api/posts/glass-morphism/like', { method: 'POST', body: { fingerprint: 'a1b2c3d4e5f60001' }, headers: { 'X-Forwarded-For': '10.9.8.1' } });
await api('/api/posts/glass-morphism/like', { method: 'POST', body: { fingerprint: 'a1b2c3d4e5f60002' }, headers: { 'X-Forwarded-For': '10.9.8.2' } });

const nowMonth = new Date().toISOString().slice(0, 7);

/* ================= jsdom 工具 ================= */
function installFetch(window) {
  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input && input.url) || String(input);
    const abs = /^https?:/i.test(raw) ? raw : BASE + raw;
    const headers = new Headers(init.headers || {});
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(abs, { ...init, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie?.() || []) {
      const kv = c.split(';')[0];
      if (kv.startsWith('blog_admin=')) cookie = kv;
    }
    return res;
  };
}

function makeDom(htmlFile, url) {
  const html = readFileSync(htmlFile, 'utf8').replace(/<script[^>]*><\/script>|<script[^>]*src=[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLCanvasElement.prototype.getContext = () => null; // jsdom 无 canvas：指纹走降级分支
  window.scrollTo = () => {};
  installFetch(window);
  return window;
}

async function evalBundle(window, bundleFile) {
  const bundle = readFileSync(bundleFile, 'utf8');
  window.eval(`(async () => {\n${bundle}\n})().catch((e) => { window.__qaError = String(e && e.stack || e); })`);
  await sleep(1000);
  if (window.__qaError) console.error('QA bundle error:', window.__qaError);
}

/* ---------- 前台首页 ---------- */
{
  const window = makeDom(`${BLOG}/index.html`, `${BASE}/index.html`);
  await evalBundle(window, './bundle-blog.js');
  const doc = window.document;
  const cards = doc.querySelectorAll('#postGrid .post-card');
  ok('首页：渲染出 3 篇已发布文章的卡片', cards.length === 3);
  ok('首页：卡片含点赞按钮 data-like-slug', !!doc.querySelector('#postGrid [data-like-slug]'));
  ok('首页：排序切换存在 3 个选项', doc.querySelectorAll('#sortSwitch [data-sort]').length === 3);
  ok('首页：分类列表注入（后端开发/设计随笔/产品）',
    [...doc.querySelectorAll('#categoryList [data-category]')].some((b) => b.textContent.includes('后端开发')));
  ok('首页：归档列表注入当前月', [...doc.querySelectorAll('#archiveList [data-month]')].some((b) => b.dataset.month === nowMonth));

  // 排序：latest 首篇为最后创建的「产品周报」；切 hot → 「Rust」置顶（浏览量最高）
  const before = doc.querySelector('#postGrid .post-card h3')?.textContent;
  doc.querySelector('#sortSwitch [data-sort="hot"]').click();
  await sleep(400);
  const after = doc.querySelector('#postGrid .post-card h3')?.textContent;
  ok('首页：切换「最热」重排（Rust 浏览量最高置顶)', after !== before && /Rust/.test(after || ''));
  ok('首页：URL 同步 sort=hot', window.location.search.includes('sort=hot'));

  // 点赞：glass-morphism 预置 2 赞回显；点 rust-notes（本机 IP 尚未赞过）+1
  const glassBtn = [...doc.querySelectorAll('#postGrid [data-like-slug]')]
    .find((b) => b.dataset.likeSlug === 'glass-morphism');
  ok('首页：预置点赞计数回显为 2', glassBtn?.querySelector('[data-like-num]')?.textContent === '2');
  const likeBtn = [...doc.querySelectorAll('#postGrid [data-like-slug]')]
    .find((b) => b.dataset.likeSlug === 'rust-notes');
  const numEl = likeBtn?.querySelector('[data-like-num]');
  const n0 = Number(numEl.textContent);
  likeBtn?.click();
  await sleep(400);
  ok('首页：点赞 +1 且进入 liked 态', Number(numEl.textContent) === n0 + 1 && likeBtn.classList.contains('liked'));

  // 分类过滤：后端开发 = 1 篇
  const catBtn = [...doc.querySelectorAll('#categoryList [data-category]')].find((b) => b.textContent.includes('后端开发'));
  catBtn.click();
  await sleep(400);
  ok('首页：按分类过滤（后端开发 = 1 篇）', doc.querySelectorAll('#postGrid .post-card').length === 1);
  ok('首页：URL 同步 category', window.location.search.includes('category='));

  doc.getElementById('resetFiltersBtn')?.click();
  await sleep(400);
  ok('首页：清除过滤恢复 3 篇', doc.querySelectorAll('#postGrid .post-card').length === 3);

  // 归档过滤：当前月 = 3 篇
  const archBtn = [...doc.querySelectorAll('#archiveList [data-month]')].find((b) => b.dataset.month === nowMonth);
  archBtn.click();
  await sleep(400);
  ok('首页：按月份归档过滤（当前月 3 篇）', doc.querySelectorAll('#postGrid .post-card').length === 3);
}

/* ---------- 前台文章页 ---------- */
{
  const window = makeDom(`${BLOG}/post.html`, `${BASE}/post.html?slug=glass-morphism`);
  await evalBundle(window, './bundle-blog.js');
  const doc = window.document;
  ok('文章页：标题渲染', /毛玻璃/.test(doc.getElementById('postTitle')?.textContent || ''));
  ok('文章页：正文渲染且带 .post-scope 容器', !!doc.querySelector('#postContent.post-scope'));
  ok('文章页：分类徽标渲染', /设计随笔/.test(doc.getElementById('postTags')?.textContent || ''));
  const likeBtn = doc.getElementById('postLikeBtn');
  ok('文章页：点赞按钮解锁且计数与后端一致（2）', likeBtn && !likeBtn.hidden && likeBtn.dataset.likeCount === '2');
  likeBtn?.click();
  await sleep(400);
  ok('文章页：点赞 +1 到 3', likeBtn.querySelector('[data-like-num]')?.textContent === '3');
}

/* ---------- admin（真实登录 + 真数据） ---------- */
{
  const window = makeDom(`${ADMIN}/index.html`, `${BASE}/admin/index.html`);
  await evalBundle(window, './bundle-admin.js');
  const doc = window.document;

  // 全新安装已 setup → 经典密码表单（无双选项）
  ok('admin：首次进入为经典密码表单（已 setup）', doc.getElementById('firstRunBlock')?.hidden !== false
    || !doc.getElementById('loginForm').classList.contains('login-form-collapsed'));
  doc.getElementById('passwordInput').value = password;
  doc.getElementById('loginForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(1200);
  if (window.__qaError) console.error('QA bundle error (admin):', window.__qaError);

  ok('admin：密码登录后进入管理界面', doc.body.dataset.auth === 'in');
  ok('admin：渲染写新文章区', !!doc.getElementById('editorForm'));
  ok('admin：分类输入框存在', !!doc.getElementById('fieldCategory'));
  await sleep(400);
  ok('admin：分类 datalist 注入选项（≥3）', (doc.getElementById('categoryOptions')?.children.length || 0) >= 3);
  ok('admin：特效预设选择框存在且含 9 个选项', (doc.getElementById('fieldEffectPreset')?.options.length || 0) === 9);
  ok('admin：特效说明 details 存在', !!doc.getElementById('effectDetails'));
  ok('admin：自定义 CSS/JS 输入框存在', !!doc.getElementById('fieldEffectCss') && !!doc.getElementById('fieldEffectJs'));
  ok('admin：数据迁移卡片存在', !!doc.getElementById('migrationCard'));
  ok('admin：迁移按钮存在', ['migrateToTgBtn', 'migrateToDiskBtn', 'mirrorPostsBtn'].every((id) => !!doc.getElementById(id)));
  ok('admin：迁移统计为真实数字',
    /^\d+$/.test(doc.getElementById('statDiskMedia')?.textContent || '') && doc.getElementById('statDiskMedia').textContent === '0');
  ok('admin：迁移范围说明（含 20MB 上限）存在', !!doc.getElementById('migrationNotes') && doc.getElementById('migrationNotes').textContent.includes('20MB'));
  ok('admin：磁盘剩余 / 缓存上限统计位存在', !!doc.getElementById('statDiskFree') && !!doc.getElementById('statCacheCap'));
  ok('admin：字节进度与取消按钮存在', !!doc.getElementById('migrationBytes') && !!doc.getElementById('migrationCancelBtn'));

  // 安全密钥（WebAuthn）：jsdom 没有 PublicKeyCredential，按“不支持”降级
  ok('admin：登录页安全密钥登录按钮存在', !!doc.getElementById('passkeyLoginBtn'));
  ok('admin：jsdom 无 WebAuthn 时登录按钮隐藏', doc.getElementById('passkeyLoginBtn')?.hidden === true);
  ok('admin：设置页安全密钥卡存在', !!doc.getElementById('passkeyCard'));
  ok('admin：jsdom 无 WebAuthn 时注册按钮禁用且提示可见', doc.getElementById('passkeyRegisterBtn')?.disabled === true && doc.getElementById('passkeySupportNote')?.hidden === false);
  await sleep(300);
  ok('admin：安全密钥空态提示渲染', (doc.getElementById('passkeyList')?.textContent || '').includes('还没有注册安全密钥'));
  ok('admin：安全密钥备注输入框存在', !!doc.getElementById('passkeyLabelInput'));

  // 打开第一篇的编辑器，字段应能被写入
  const firstEdit = doc.querySelector('[data-act="edit"]');
  if (firstEdit) {
    firstEdit.click();
    await sleep(600);
    ok('admin：打开编辑器后标题已填充', (doc.getElementById('fieldTitle')?.value || '').length > 0);
    ok('admin：分类字段可写入', (() => { doc.getElementById('fieldCategory').value = '测试分类'; return doc.getElementById('fieldCategory').value === '测试分类'; })());
    doc.getElementById('fieldEffectPreset').value = 'sakura';
    ok('admin：特效预设可选择', doc.getElementById('fieldEffectPreset').value === 'sakura');
  } else {
    ok('admin：文章列表存在可编辑的行', false);
  }
}

const failed = results.filter(([, v]) => !v);
console.log(`\n总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`);
shutdown();
process.exit(failed.length ? 1 : 0);
