# 霓光博客 · Nebula Blog

一个只有 **12MB 内存占用** 的自托管博客：**Rust (axum) 后端 + SQLite**，毛玻璃 × Material You (M3) 界面，一条命令部署到 Ubuntu / Debian VPS。

- 🚀 **一键部署**：`curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh | sudo bash`
- 🌐 **全自动 IP 检测 + HTTPS**：支持普通域名（certbot 自动签发 Let's Encrypt）、**Cloudflare 橙色云**（小黄云）域名、以及 `随机前缀.IP.nip.io` 免费域名、裸 IP
- 📱 **全响应式**：手机 = 抽屉侧边栏；桌面 = 高密度信息布局（博客瀑布流 / 后台 M3 Navigation Rail）
- 🌗 **亮 / 暗双主题**、极光背景动画、骨架屏、Micro-interaction 动效（支持 `prefers-reduced-motion`）
- ✍️ **管理员面板**：仪表盘、Markdown 实时预览编辑器、草稿 / 发布、标签、浏览量统计、修改密码
- 📖 **博客前台**：文章瀑布流、全文搜索、标签过滤、RSS (`/rss.xml`)、阅读进度条、文章目录、上一篇 / 下一篇
- 🔒 **安全**：argon2 密码哈希、HttpOnly 会话、登录限流、ammonia 白名单渲染 Markdown

## 架构

```
┌───────────────┐        ┌──────────────────────────────────────────┐
│   浏览器       │  HTTPS │  Nginx (:80/:443)                         │
│  前台 / 后台   │ ──────▶ │   ├─ /          → 静态文件（博客前台）      │
└───────────────┘        │   └─ /api/*     → 127.0.0.1:8080        │
                          └──────────────┬─────────────────────────┘
                                         ▼
                          ┌───────────────────────────────┐
                          │  blog-backend (Rust · axum)    │
                          │  /api/posts /api/admin/* ...   │
                          │  ServeDir: blog/ admin/ shared/ │
                          └──────────────┬─────────────────┘
                                         ▼
                              SQLite (WAL)  /var/lib/blog/blog.db
```

目录即架构（前后端共用同一 `docs/`，无构建步骤、无重复代码）：

```
docs/                  # ← GitHub Pages 根目录，同时被后端 ServeDir 托管
  index.html           #   Pages 落地页（博客 / 管理员面板双入口）
  blog/                #   博客前台（生产站 / 直接提供）
  admin/               #   管理员面板（生产站 /admin）
  shared/              #   两端共享：M3+玻璃 设计令牌、api.js、ui.js、demo-data.js
backend/               # Rust 后端（axum + sqlx/SQLite）
  src/                 #   main → config / db / routes{public,admin,auth} / state / markdown
  migrations/          #   0001_init.sql（自动迁移）
deploy/install.sh      # 一键部署脚本（Ubuntu / Debian）
```

## 一键部署

```bash
curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh | sudo bash
```

脚本会依次：装依赖（nginx / certbot / gcc / sqlite3）→ 装 Rust（如无）→ 拉取源码 → `cargo build --release` → 创建 `blog` 系统用户 → 写入 systemd 服务 → 配置 Nginx 反代 → 按模式配置 HTTPS → 健康检查 → 输出地址与随机管理员密码（保存在 `/root/blog-credentials.txt`）。

### 三种对外访问模式

| 模式 | 触发条件 | 结果 |
| --- | --- | --- |
| **普通域名** | 有域名且未套 CF | certbot HTTP-01 自动签发 Let's Encrypt 受信证书 + 强制 HTTPS 跳转 |
| **Cloudflare 橙色云** | 有域名且套小黄云 | 源站 443 自签证书 + 80，CF 边缘持受信证书；请把 CF SSL/TLS 模式设为 **Full** |
| **nip.io 免费域名** | 无域名 | 生成 `blog-xxxx.<公网IP>.nip.io`，同样可签发受信证书 |
| **裸 IP（HTTP）** | 无域名且拒绝 nip.io | `http://你的IP` 纯明文 |

### 常用参数

```bash
sudo bash install.sh --domain blog.example.com          # 指定域名
sudo bash install.sh --domain blog.example.com --cf yes # 套了 Cloudflare 橙色云
sudo bash install.sh --nip yes                          # 无域名，用随机 nip.io
sudo bash install.sh --admin-password '你的密码'         # 首次部署指定密码（≥8 位）
sudo bash install.sh --reset-password '新密码'           # 重置管理员密码
sudo bash install.sh --uninstall [--purge]              # 卸载（--purge 连数据一起删）
sudo bash install.sh -y                                 # 全默认（nip.io 模式）
```

脚本幂等：可重复执行（已克隆则 `git pull` 升级 + 重启服务）。

> 如果 `scp`/`curl` 被墙或 GitHub 不可达，可先在任意机器下载本仓库，再 `sudo bash deploy/install.sh`。

## 本地开发

```bash
# 1) 构建前端不需要任何工具 —— 直接用任意静态服务器预览
python3 -m http.server -d docs 8000
# 打开 http://localhost:8000           → 双入口落地页（预览模式，内置演示数据）

# 2) 起后端（需要 Rust）
cd backend
STATIC_DIR=../docs DATABASE_URL=sqlite:/tmp/nebula-dev.db cargo run
# 打开 http://localhost:8080/          → 博客前台（真实数据）
# 打开 http://localhost:8080/admin     → 管理员面板
```

本地首次启动若未设 `ADMIN_PASSWORD`，会生成随机密码打印到日志（只显示一次）；也可 `ADMIN_PASSWORD=dev-password-123 cargo run` 指定。

## 管理员面板 & 博客前台（GitHub Pages）

`main` 分支的 `/docs` 目录可直接由 **GitHub Pages** 托管，用于肉眼验收界面：

开启方式：仓库 **Settings → Pages → Build and deployment**。本仓库 Pages 源为 `main` /（根目录），根路径 `/index.html` 会自动跳转到 `/docs/`；也可以把源改为 `main` / `/docs`（两种配置均可用）。

 Pages 上是**纯静态**环境，没有后端，因此两个界面都会自动进入**预览模式**：

- 博客前台 / 管理员面板显示「📡 预览模式」提示条
- 管理员面板**任意密码都能登录**，增删改查只在内存里生效（刷新即还原）
- 追加 `?api=https://你的域名` 可让静态页面直接联调真实后端

> 正式部署后无需 Pages：`/` 就是博客前台，`/admin` 就是管理员面板，数据全部保存在你自己的服务器。

## API 速查

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/posts?q=&tag=&page=` | 已发布文章分页（每页 9 篇） |
| GET | `/api/posts/{slug}` | 文章详情（HTML 已渲染并消毒） |
| POST | `/api/posts/{slug}/view` | 浏览量 +1 |
| GET | `/api/tags` | 标签及文章数 |
| GET | `/rss.xml` | RSS 2.0 |
| POST | `/api/admin/login` · `logout` · GET `me` | 会话管理（HttpOnly Cookie） |
| GET/POST | `/api/admin/posts` | 列表（含草稿）/ 创建 |
| GET/PUT/DELETE | `/api/admin/posts/{id}` | 详情 / 更新 / 删除 |
| POST | `/api/admin/posts/{id}/toggle-publish` | 快速切换发布状态 |
| POST | `/api/admin/preview` | Markdown → HTML 预览 |
| GET | `/api/admin/stats` | 仪表盘统计 |
| POST | `/api/admin/password` | 修改密码（吊销其它会话） |

错误响应统一为 `{"error": "…"}`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `BIND` | `127.0.0.1:8080` | 监听地址（Nginx 反代到此） |
| `DATABASE_URL` | `sqlite:blog.db` | SQLite 连接串 |
| `STATIC_DIR` | `docs` | 静态文件根目录 |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | 对外基础地址（RSS 用） |
| `COOKIE_SECURE` | `false` | HTTPS 时为 `true` |
| `ADMIN_PASSWORD` | — | 仅首次启动写入（≥8 位），用完即可删 |
| `RESET_ADMIN_PASSWORD` | — | 设置后启动即重置管理员密码 |
| `RUST_LOG` | `info` | 日志级别 |

## 路线图

- [x] 文章 CRUD / Markdown 实时预览 / 标签 / 全文搜索 / RSS / 浏览量
- [x] GitHub Pages 双入口预览（自动回落演示数据）
- [ ] 评论（按篇开关）、点赞
- [ ] 全文索引（SQLite FTS5）
- [ ] 图片上传（本地 `media/` + Nginx 直出）
- [ ] 多账号 / 角色、操作审计日志
- [ ] 对象存储（S3 兼容）可选后端

## License

MIT
