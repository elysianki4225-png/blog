/**
 * 博客前台入口（index.html 与 post.html 共用）
 *
 * 数据策略：
 *  - 正常部署：走同源 /api（Nginx 反代到 Rust 后端）
 *  - GitHub Pages / 后端不可达：自动回落到 shared/demo-data.js 的演示数据（预览模式）
 */

import './context.js';
import './home.js';
import './post.js';
