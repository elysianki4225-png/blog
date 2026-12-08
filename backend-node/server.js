//! 博客后端 Node.js 版入口：配置 → 数据库迁移 → 主密钥 → 路由 → 静态托管。
//! 与 Go 版本保持一致的 HTTP API 契约，供前端 docs/ 直接调用。
//! 运行要求：Node >= 22.5（node:sqlite），启动参数需带 --experimental-sqlite。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fromEnv, databaseFile, defaultSecretPath } from './src/config.js';
import {
  connectAndMigrate, ensureAdminPassword, ensureFTS,
  migrateLegacyPlaintext, seedDemoContent, purgeOldIPHashes, recoverInterruptedJobs,
} from './src/db.js';
import { loadOrCreateKey, encryptStr, decryptStr } from './src/crypto.js';
import { ensureSiteDefaults as settingsEnsureSiteDefaults, load as loadSettings } from './src/settings.js';
import { createRouter, sendError, writeErr, sessionValid, cookieValue, LoginLimiter } from './src/http.js';
import { registerPublicRoutes } from './src/routes/public.js';
import { registerAdminRoutes } from './src/routes/admin.js';
import { evictCacheToCapPublic } from './src/media.js';

const cfg = fromEnv();

// ---------- 静态文件（对齐 Go http.FileServer 的常用行为） ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.map': 'application/json',
};

function sendPlainText(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

function serveFile(res, filePath, req) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    sendPlainText(res, 404, '404 page not found\n');
    return;
  }
  if (st.isDirectory()) {
    sendPlainText(res, 404, '404 page not found\n');
    return;
  }
  // If-Modified-Since（Go FileServer 行为）
  const ims = req.headers['if-modified-since'];
  if (ims) {
    const t = Date.parse(ims);
    if (Number.isFinite(t) && Math.floor(st.mtimeMs / 1000) * 1000 <= t) {
      res.writeHead(304);
      res.end();
      return;
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    'Last-Modified': st.mtime.toUTCString(),
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

// serveStatic 目录静态托管（index.html / 301 补斜杠 / 防穿越）。
function serveStatic(dir, urlPath, req, res) {
  // 防路径穿越：解析后必须仍在 dir 内
  const rel = decodeURIComponent(urlPath);
  if (rel.includes('\0')) {
    sendPlainText(res, 404, '404 page not found\n');
    return;
  }
  const target = path.normalize(path.join(dir, rel));
  const root = path.resolve(dir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    sendPlainText(res, 404, '404 page not found\n');
    return;
  }
  let st = null;
  try {
    st = fs.statSync(target);
  } catch { /* missing */ }
  if (st && st.isDirectory()) {
    if (!urlPath.endsWith('/')) {
      res.writeHead(301, { Location: urlPath + '/' + (req.url.split('?')[1] ? '?' + req.url.split('?')[1] : '') });
      res.end();
      return;
    }
    serveFile(res, path.join(target, 'index.html'), req);
    return;
  }
  if (st) {
    serveFile(res, target, req);
    return;
  }
  sendPlainText(res, 404, '404 page not found\n');
}

// ---------- 启动 ----------

async function main() {
  // 1. 数据库连接 + 迁移
  let db;
  try {
    db = connectAndMigrate(databaseFile(cfg));
  } catch (err) {
    console.error(`数据库初始化失败: ${err.message}`);
    process.exit(1);
  }
  void db;

  // 2. 管理员密码初始化
  try {
    await ensureAdminPassword(cfg);
  } catch (err) {
    console.error(`管理员密码初始化失败: ${err.message}`);
    process.exit(1);
  }

  // 3. 内容加密主密钥（固定、服务器驻留，0600）
  const masterKey = loadOrCreateKey(defaultSecretPath(cfg.uploadDir));

  // 4. 站点缺省设置（meta）与 FTS5 虚表
  const fb = { siteName: cfg.siteName, siteAccent: cfg.siteAccent };
  try {
    settingsEnsureSiteDefaults(fb);
  } catch (err) {
    console.error(`站点默认设置初始化失败: ${err.message}`);
    process.exit(1);
  }
  const ftsOk = ensureFTS() && cfg.ftsEnabled;

  // 5. 老库迁移：明文正文 → 密文 BLOB（幂等）
  try {
    migrateLegacyPlaintext(masterKey, encryptStr, decryptStr);
  } catch (err) {
    console.error(`老库迁移失败: ${err.message}`);
    process.exit(1);
  }

  // 6. FTS 与正文不一致时自愈
  if (ftsOk) {
    try {
      const { ftsCount, postCount, rebuildFTS } = await import('./src/db.js');
      if (ftsCount() !== postCount()) rebuildFTS(masterKey, decryptStr);
    } catch (err) {
      console.error(`FTS 重建失败: ${err.message}`);
    }
  }

  // 7. 种子示例内容（首次启动且无文章）
  try {
    seedDemoContent(masterKey, encryptStr);
  } catch (err) {
    console.error(`种子内容写入失败: ${err.message}`);
    process.exit(1);
  }

  // 8-9. 点赞 IP 清理 + 残留任务标记
  purgeOldIPHashes();
  recoverInterruptedJobs();

  // 10. 上传目录就位 + TG 缓存裁剪
  try {
    fs.mkdirSync(cfg.uploadDir, { recursive: true, mode: 0o755 });
  } catch (err) {
    console.error(`上传目录初始化失败: ${err.message}`);
    process.exit(1);
  }
  evictCacheToCapPublic(cfg);

  // 应用上下文
  const app = { cfg, masterKey, limiter: new LoginLimiter() };

  // 路由
  const router = createRouter();
  registerPublicRoutes(router, app);
  registerAdminRoutes(router, app);

  const adminDir = path.join(cfg.staticDir, 'admin');
  const sharedDir = path.join(cfg.staticDir, 'shared');
  const blogDir = path.join(cfg.staticDir, 'blog');

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://localhost');
      const pathname = u.pathname;
      const isAPI = pathname.startsWith('/api/') || pathname === '/rss.xml';

      if (isAPI) {
        const m = router.match(req.method || 'GET', pathname);
        if (!m) {
          // Go 行为：未知 /api 路径落到 FileServer → 404 文本
          serveStatic(blogDir, pathname, req, res);
          return;
        }
        if (m.methodNotAllowed) {
          sendPlainText(res, 405, '405 method not allowed\n');
          return;
        }
        if (m.opts.admin) {
          const token = cookieValue(req, 'blog_admin') || '';
          if (!sessionValid(token)) {
            writeErr(res, 401, '未登录或会话已过期');
            return;
          }
        }
        const ctx = { req, res, params: m.params, query: u.searchParams, app };
        await m.handler(ctx);
        if (!res.writableEnded) {
          sendPlainText(res, 500, 'handler 未结束响应\n');
        }
        return;
      }

      // 静态托管
      if (pathname === '/admin') {
        res.writeHead(301, { Location: '/admin/' });
        res.end();
        return;
      }
      if (pathname === '/shared') {
        res.writeHead(301, { Location: '/shared/' });
        res.end();
        return;
      }
      if (pathname === '/admin/' || pathname.startsWith('/admin/')) {
        serveStatic(adminDir, pathname.slice('/admin'.length), req, res);
        return;
      }
      if (pathname === '/shared/' || pathname.startsWith('/shared/')) {
        serveStatic(sharedDir, pathname.slice('/shared'.length), req, res);
        return;
      }
      serveStatic(blogDir, pathname, req, res);
    } catch (err) {
      try {
        if (!res.writableEnded) sendError(res, err);
      } catch { /* noop */ }
    }
  });

  server.listen(cfg.port, cfg.host, () => {
    console.log(`博客后端启动，监听 http://${cfg.bind}`);
  });
}

main();
