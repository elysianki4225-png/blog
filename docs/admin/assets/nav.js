/**
 * 管理员面板 · 侧栏导航与 section 切换
 */

import { bindDrawer } from '../../shared/ui.js';
import { $ } from './context.js';
import { refreshMigrationView } from './migration.js';

const sections = ['dashboard', 'posts', 'editor', 'settings'];
const drawerCtl = bindDrawer({
  toggle: $('adminMenuToggle'),
  drawer: $('adminDrawer'),
  scrim: $('adminDrawerScrim'),
});

export function goSection(name) {
  if (!sections.includes(name)) return;
  if (name === 'settings') refreshMigrationView();
  sections.forEach((s) => $(`section-${s}`).classList.toggle('active', s === name));
  document.querySelectorAll('.nav-btn[data-section]').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.section === name));
  drawerCtl?.setOpen(false);
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('.nav-btn[data-section]').forEach((btn) =>
  btn.addEventListener('click', () => goSection(btn.dataset.section)));
document.querySelectorAll('[data-section-link]').forEach((btn) =>
  btn.addEventListener('click', () => goSection(btn.dataset.sectionLink)));