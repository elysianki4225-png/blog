/**
 * 管理员面板入口：装配各模块、启动鉴权与数据刷新。
 * 预览模式（GitHub Pages / 后端不可达）：任意密码进入，演示数据仅存内存。
 */

import { api } from '../../shared/api.js';
import { DEMO, bus } from './context.js';
import { initAuth, setAuth, setInsecureBanner, getDemoInsecure } from './auth.js';
import './nav.js'; // 侧栏导航绑定（副作用导入）
import { refreshDashboard } from './dashboard.js';
import { refreshPosts } from './posts.js';
import { refreshCategoryOptions } from './editor.js';
import { initSettingsWorkbench } from './settings.js';
import { refreshMigrationView } from './migration.js';

async function refreshAll() {
  // 容错：任何一块失败不拖垮整个后台（离线演示 / 单接口故障时依然可用）
  const results = await Promise.allSettled([refreshDashboard(), refreshPosts(), refreshCategoryOptions()]);
  for (const r of results) {
    if (r.status === 'rejected') console.warn('进入后台的数据块失败：', r.reason);
  }
}

async function enterApp() {
  setAuth('in');
  await refreshAll();
  await initSettingsWorkbench().catch((e) => console.warn('设置工作台加载失败：', e));
  await refreshMigrationView().catch((e) => console.warn('迁移卡加载失败：', e));
  // 无密码不安全横幅：依据 me.passwordless 决定是否持续显示（DEMO 按演示选择走）
  try {
    const me = await api('/api/admin/me');
    setInsecureBanner(Boolean(me?.passwordless));
  } catch {
    setInsecureBanner(DEMO ? getDemoInsecure() : false);
  }
}

// 编辑器保存/删除后请求全量刷新
bus.addEventListener('admin:refresh-all', () => { refreshAll(); });

initAuth(enterApp);

// 启动：已有会话直接进入后台；否则停在登录页
(async function boot() {
  if (DEMO) {
    setAuth('out'); // 预览模式：停在登录页，任意密码即可进入
    return;
  }
  try {
    await api('/api/admin/me');
    await enterApp();
  } catch {
    setAuth('out');
  }
})();
