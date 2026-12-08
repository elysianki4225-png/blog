/**
 * 博客前台入口（index.html 与 post.html 共用）
 *
 * 数据策略：
 *  - 正常部署：走同源 /api（Nginx 反代到 Go / Node.js 后端）
 */

import './context.js';
import './home.js';
import './post.js';
