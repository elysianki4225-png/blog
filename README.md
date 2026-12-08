# 自托管博客

**Go / Node.js 双实现后端 + SQLite**，Material You (M3) 界面。Markdown 写作、标签、全文搜索、RSS、匿名点赞。一条命令部署到 Ubuntu / Debian 的 VPS，部署时可选后端。

## 功能

- 文章 CRUD、Markdown 实时预览、草稿 / 发布、标签、分类、浏览量统计
- 全文搜索（FTS5：标题 / 摘要 / 正文）、RSS (`/rss.xml`)、按月归档
- 亮 / 暗双主题、响应式（手机抽屉侧边栏，桌面高密度布局）
- 管理员面板：仪表盘、Markdown 写作、文章管理、修改密码、安全密钥登录（WebAuthn/FIDO2）
- argon2 密码哈希、HttpOnly 会话（7 天可吊销）、登录限流、白名单消毒渲染 Markdown
- 排序（最新/最热/最早）、标签/分类/归档过滤、匿名点赞（指纹 + IP 双去重）
- 磁盘 ↔ Telegram 加密存储双向迁移（带预检、断线续跑、取消），图片/视频 AES-256-GCM 密文存储
- Telegram 代理（直连 / SOCKS5 / HTTP / 本机 Xray 回环）、域名一键应用（Nginx + HTTPS）

## 双后端怎么选

两套后端是**同一份 HTTP API 契约**的独立实现，共用同一套数据库迁移、密钥格式与前端；同一数据目录可以在两者之间直接切换（密码哈希、密文、会话、媒体互相兼容）。CI 与本地验收对两者跑同一套冒烟/集成测试。

| | **Go（默认）** | **Node.js** |
| --- | --- | --- |
| 形态 | 编译出的单二进制，无运行时依赖 | 源码直跑，需要 Node ≥ 22.5（`node:sqlite`）+ npm 依赖 |
| 资源占用 | 更低（常驻内存小、启动快） | 略高（V8 常驻） |
| 适合场景 | **大多数生产部署**：小内存 VPS、长期运行、希望运维最简单（一个文件就是程序） | 服务器上**已有 Node 环境**、或你更熟悉 JS 想直接读改源码调试、希望与前端同语言维护 |
| 依赖安装 | 安装脚本自动装 Go 工具链并 `go build` | 安装脚本自动装 Node 官方 tarball 并 `npm ci`（默认源失败自动切镜像） |
| 运行入口 | `/usr/local/bin/blog-backend` | 同一路径（包装脚本 → `backend-node/server.js`） |

```bash
sudo bash deploy/install.sh                 # Go 后端（默认）
sudo bash deploy/install.sh --backend node  # Node.js 后端
```

更新时自动沿用已安装的后端；`/api/health` 返回 `backend: "go" | "node"`（响应头 `X-Blog-Backend`），管理面板「设置 → 关于」会显示当前运行的是哪套。

## 架构

```
┌───────────────┐        ┌──────────────────────────────────────────┐
│   浏览器       │  HTTPS │  Nginx (:80/:443)                         │
│  前台 / 后台   │ ──────▶ │   ├─ /          → 静态文件（博客前台）      │
└───────────────┘        │   └─ /api/*     → 127.0.0.1:8080        │
                         └──────────────────┬──────────────────────┘
                                            ▼
                         ┌────────────────────────────────────┐
                         │  blog-backend（Go 或 Node.js）       │
                         │  /api/posts /api/admin/* ...        │
                         │  静态托管：docs/{blog,admin,shared}/  │
                         └──────────────────┬─────────────────┘
                                            ▼
                             SQLite (WAL)  /var/lib/blog/blog.db
                             密文媒体      /var/lib/blog/uploads/
                             主密钥        /var/lib/blog/secret.key (0600)
```

目录即架构（前后端共用同一 `docs/`，前端无构建步骤）：

```
docs/                      # 前端（同时被后端静态托管）
  blog/                    #   博客前台：index.html post.html + assets/
  admin/                   #   管理员面板单页应用 + assets/
  shared/                  #   共享：M3 设计令牌、api.js、ui.js、likes.js、effects.js 等
backend-go/                # Go 后端（net/http + database/sql + mattn/go-sqlite3）
backend-node/              # Node.js 后端（node:sqlite + 手写路由；依赖 marked/sanitize-html/hash-wasm/busboy）
deploy/install.sh          # 一键部署脚本（Ubuntu / Debian，--backend 选择后端）
qa/                        # jsdom 集成验收（41 项：自动拉起 Node 后端 + 真 API 断言）
```

## 一键部署

```bash
curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh | sudo bash
```

脚本会依次：装依赖（nginx / certbot / sqlite3，Go 后端另装 golang-go）→ 装后端工具链（Go 或 Node.js，按 `--backend`）→ 拉取源码 → 编译 / `npm ci` → 创建 `blog` 系统用户 → 写入 systemd 服务 → 配置 Nginx 反代 → 按模式配置 HTTPS → 健康检查 → 输出地址（`--admin-password` 指定时写入 `/root/blog-credentials.txt`；未指定则**首次进入 /admin 时自选**，见下）。全程带进度条，长步骤原地刷新已用时，不会看起来像卡死。

**首次进入 /admin 的两个选择**（全新安装且未指定 `--admin-password` 时）：

1. **不设置密码，直接进入** —— 马上开始写博客；顶部会**持续显示「未设置管理员密码」不安全横幅**，补设后横幅即消失。
2. **自动生成密码（推荐）** —— 面板生成一枚强密码并**只显示这一次**（记得复制保存）；之后按普通密码登录。忘记密码可 `Wu` → 8 重置或 `RESET_ADMIN_PASSWORD=新密码` 重启服务。

**已安装过时**（存在 `/opt/blog`、`blog-backend`、`blog` 服务或数据目录）会先询问：`1) 更新`（推荐，保留数据与配置）还是 `2) 卸载后全新安装`（再确认是否删除数据目录）；非交互（`-y`）默认更新，绝不会自动删除数据。交互等待默认 180 秒，超时按安全默认值继续。

### 对外访问模式

| 模式 | 触发条件 | 结果 |
| --- | --- | --- |
| **普通域名** | 有域名且未套 CF | certbot HTTP-01 自动签发 Let's Encrypt 受信证书 + 强制 HTTPS 跳转 |
| **Cloudflare 橙色云** | 有域名且套小黄云 | 源站 443 自签证书 + 80，CF 边缘持受信证书；请把 CF SSL/TLS 模式设为 **Full** |
| **nip.io 免费域名** | 无域名 | 生成 `blog-xxxx.<公网IP>.nip.io`，同样可签发受信证书 |
| **裸 IP（HTTP）** | 无域名且拒绝 nip.io | `http://你的IP` 纯明文 |

**存储模式（设置 → 图片与正文存储）**：

- **磁盘模式（默认）**：密文直接落 `/var/lib/blog/uploads/`，无需外部服务。
- **Telegram 模式**：图片 / 视频密文全部存 TG（指定频道 / 群 / 私聊），**本机磁盘只留 `blog.db` 索引、配置与受限的密文缓存**（默认 ≈ 磁盘总量 5%，16MB–1GB；`BLOG_CACHE_MAX_MB` 可覆盖，设 `BLOG_CACHE_MAX_MB=16` 可近似关掉缓存）。
- 上传超限（两种模式一致）：图片 > 8MB、视频 > 19MB 会被**拦下并询问**；图片若可压缩，会先问「要不要压缩」；视频超限只能拦下（先用剪映 / HandBrake / ffmpeg 降码率）。上游读取上限 20MB（TG getFile），所以视频压到 19MB 以下才能安全读取。

**Telegram 代理（设置 → Telegram 代理）**：境内 VPS 直连 TG 常被墙，此卡片只影响**后端发往 TG 的流量**（访客不受影响）。部署脚本会探测服务器位置与 TG 直连情况，检测到异常时管理面板会提示。可选：直连 / SOCKS5 / HTTP(S)（地址支持 `user:pass@`，必须带端口）/ **Xray**（本机回环 SOCKS → 你自己的境外节点，vless/vmess 分享链接；安装前需勾选法律免责声明，卸载随时可做）。Xray 仅按需安装，不附带任何免费节点。

### 常用参数

```bash
sudo bash deploy/install.sh --backend go|node           # 选择后端（默认 go）
sudo bash deploy/install.sh --domain blog.example.com   # 指定域名
sudo bash deploy/install.sh --domain blog.example.com --cf yes
sudo bash deploy/install.sh --name '我的博客'
sudo bash deploy/install.sh --nip yes                   # 无域名，用随机 nip.io
sudo bash deploy/install.sh --admin-password '你的密码'  # 首次部署指定密码（≥8 位）
sudo bash deploy/install.sh --reset-password '新密码'
sudo bash deploy/install.sh --uninstall [--purge]       # 保留卸载 / 干净卸载
sudo bash deploy/install.sh --update                    # 已安装时直接更新
sudo bash deploy/install.sh --reinstall [--purge]
sudo bash deploy/install.sh -y                          # 全默认，不交互
```

脚本幂等：可重复执行（已克隆则 `git pull` 升级 + 重启服务）。

## 安全模型（内容加密与密钥）

**存到服务器上的东西**：

- 文章**正文**以 AES-256-GCM 密文存库（`posts.content_cipher`）；标题、摘要、标签等索引字段是明文（用于列表/搜索展示）。
- 图片 / 视频整体加密后落盘（`uploads/<sha>.bin`）或发到 Telegram——**Telegram 侧和磁盘上都只有密文**，TG 消息被截获也读不出内容。
- 管理员密码是 argon2id 哈希（不可逆）；会话是随机 token；WebAuthn 只存公钥。

**密钥（`secret.key`）**：

- 首次启动自动生成 32 字节随机密钥，权限 `0600`，**不写进数据库、不出网络、不进日志**；加密使用「随机 nonce + 密文 + 认证标签」，密钥本身从不与密文一同存档。
- 可用 `SECRET_FILE` 把密钥放到**与数据不同的挂载点**（例如单独的小分区/加密卷），数据库和备份泄露也解不开。

**这套方案防什么 / 不防什么（诚实说明）**：

| 防得住 | 防不住 |
| --- | --- |
| 数据库文件、备份、磁盘被拷走（无密钥读不出正文与媒体） | **服务器在线被 root 级恶意程序控制**：博客进程自己必须持有密钥才能解密提供页面，同权限的在线窃取者可以从进程内存拿到它——任何纯软件加密方案都绕不开这一点（同理：手机被 root 后，任何聊天 App 的"端到端加密"也挡不住） |
| Telegram 消息 / TG 服务器侧被监听（只见密文） | 进程被攻破后的注入、键盘记录等（属于主机安全范畴） |
| 同机其它本地用户读你的库和媒体（0600 + 系统用户隔离） | 运维者本人（他本来就能看你的博客内容） |
| 密码撞库（argon2id）、暴力登录（限流 + 会话吊销） | 物理控制且长期离线的内存攻击（超出本项目范围） |

再往上一层需要 KMS/TPM 硬件或外部密钥管理，属于不同量级的方案，本项目刻意不做（避免过度设计）。**结论：默认配置适合自托管博客的真实威胁（库泄露、备份泄露、TG 侧监听）；请保持系统与面板密码的常规安全维护。**

## 安全密钥登录（WebAuthn / FIDO2）

管理员面板支持像 Google 安全密钥那样的**免密码登录**，手机和电脑都能用：

- **电脑**：Windows Hello、macOS Touch ID、浏览器内置口令、任意 FIDO2 硬件密钥（YubiKey、飞天、Titan 等）
- **手机**：iOS/Android 本机注册的通行密钥（Face ID / 指纹 / 屏幕锁），或插在手机上的硬件密钥

使用方法：

1. 先用密码（或首次进入方式）登录后台 → 「设置 → 安全密钥」
2. 填一个备注（如「我的手机」「YubiKey 5C」），点「＋ 注册新的安全密钥」，按浏览器提示验证
3. 退出后，登录页点「使用安全密钥登录」即可免密码进入；可注册多枚（手机 + 电脑各一枚互为备份）
4. 不用某枚密钥时「删除」即可，删掉立刻失效

细节：

- 注册/删除需要**已登录会话**；登录接口公开，但与密码登录共用同一套限流（5 分钟 30 次失败）
- 每枚密钥只保存**公钥**等验证材料（私钥永远不出你的设备），凭据落在 `webauthn_credentials` 表
- 密钥绑定站点域名（RP ID = `PUBLIC_BASE_URL` 的域名）：换域名后旧密钥需重新注册
- `PUBLIC_BASE_URL` 是 IP 时安全密钥自动禁用（登录页按钮隐藏，其余功能不受影响）
- 密钥丢光了密码仍然可用；都忘了就 `Wu` → 8 重置密码

## 服务器快照与卸载

部署时会在**安装前**记录服务器快照（`/var/log/blog-snapshots.jsonl` + `/etc/blog/snapshots/`：dpkg 包清单、nginx 默认站点、现有用户等基线），**安装后**再记一份（新带入的包、创建的路径、域名）。干净卸载（`--uninstall --purge`）依据快照删除博客专属内容并还原系统：

- 删除 systemd 服务、Nginx 站点（若安装前有默认站点则恢复）、`/opt/blog`、`/var/lib/blog`、`/etc/blog`、`/usr/local/bin/blog-backend|Wu|blog-doctor|blog-domain-apply`、证书、凭据文件、部署/快照日志、journald 上限
- **apt 包默认不动**（可能多个程序共用，交互下询问才 purge 新带入的包）
- 移除 `blog` 系统用户

## Wu 控制台

部署完成后，VPS 上输入 **`Wu`** 回车即进入管理控制台（root）：

```
Wu            # 进入菜单
Wu status     # 状态：服务/健康/端口/磁盘
Wu doctor     # 自检并自动修复（10 项）
Wu logs       # 查看日志（选格式）
Wu snapshot   # 查看部署快照
Wu restart    # 重启博客服务
Wu uninstall keep|clean   # 保留卸载 / 干净卸载
```

菜单里可以：状态与健康检查、查看日志（**后端 journald / 部署日志 / nginx 错误日志 / 快照 / vault.jsonl** × 行数/仅错误/关键词/实时 follow）、**自检自愈**（服务/健康/nginx 语法/端口/磁盘/journald 上限/vault 轮转/权限/SQLite `quick_check`/证书有效期/快照核对）、**更新**、**快照**、**卸载**、**重置管理员密码**。

## 日志上限（防止写满磁盘）

- `journalctl`：`/etc/systemd/journald.conf.d/50-blog.conf` 限制 `SystemMaxUse=64M`（部署时自动写入并 vacuum）
- 部署/apt 日志：`/var/log/blog-deploy*.log` 超过 4MB 自动截断保留末尾 2MB
- 快照 `blog-snapshots.jsonl`：内置 5MB 自截断
- `vault.jsonl`（TG 迁移流水）：后端自动轮转，阈值 `BLOG_VAULT_MAX_MB`（MB，默认 10，范围 1–100）
- `blog-doctor` 每次自检会顺带 vacuum journald 并截断超限日志

> 如果 GitHub 不可达，可先在任意机器下载本仓库，再 `sudo bash deploy/install.sh`。
> 忘记管理员密码：VPS 执行 `Wu` → 8 重置，或 `RESET_ADMIN_PASSWORD=新密码` 重启服务。

## 站点名字

名字**不写死**在任何模板里：

- 部署时 `--name '博客名'` → 环境变量 `SITE_NAME`，RSS 标题和 `/api/health` 都会带回，前端**优先用后端返回的名字**（一处同时改前后台）
- 本地无后端时前端回落 `docs/shared/site.js` 的默认值

## 本地开发

```bash
# —— Go 后端 ——
cd backend-go
STATIC_DIR=../docs DATABASE_URL=sqlite:/tmp/blog-dev.db \
  BIND=127.0.0.1:8080 PUBLIC_BASE_URL=http://localhost:8080 go run -tags fts5 .

# —— Node.js 后端（需要 Node >= 22.5）——
cd backend-node
npm ci
BIND=127.0.0.1:8080 UPLOAD_DIR=/tmp/blog-dev/upload \
  DATABASE_URL=sqlite:/tmp/blog-dev/blog.db STATIC_DIR=../docs \
  PUBLIC_BASE_URL=http://localhost:8080 \
  node --experimental-sqlite server.js

# 打开 http://localhost:8080/       → 博客前台（真实数据）
# 打开 http://localhost:8080/admin  → 管理员面板
```

本地首次启动若未设 `ADMIN_PASSWORD`，`/admin` 会进入「无密码通道」：可选不设密码直接进（持续不安全横幅）或自动生成密码。

**前端验收**（jsdom 集成测试，自动拉起 Node 后端建夹具数据）：

```bash
cd qa && npm ci && npm run qa     # 41 项断言
```

> 本地体验安全密钥：用 `http://localhost:8080` 访问即可（`localhost` 是安全上下文）；局域网 IP 不行。

## API 速查

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（`site_name`、`backend: go\|node`） |
| GET | `/api/posts?q=&tag=&category=&month=&sort=&cursor=` | 已发布文章（keyset 分页，每页 9 篇） |
| GET | `/api/posts/{slug}` | 文章详情（HTML 已渲染并消毒） |
| POST | `/api/posts/{slug}/view` | 浏览量 +1 |
| GET · POST | `/api/posts/{slug}/like` | 点赞状态 / 切换（指纹 + IP 去重） |
| GET | `/api/tags` · `/api/categories` · `/api/archive` · `/api/stats` | 标签 / 分类 / 归档 / 公开统计 |
| GET | `/rss.xml` | RSS 2.0（最新 20 条） |
| POST | `/api/admin/login` · `logout` · GET `me` | 会话管理（HttpOnly Cookie） |
| POST | `/api/admin/passkeys/login/start` · `login/finish` | 安全密钥登录（签发同一会话 Cookie） |
| POST | `/api/admin/passkeys/register/start` · `register/finish` | 注册安全密钥（需会话） |
| GET · DELETE | `/api/admin/passkeys` · `/api/admin/passkeys/{id}` | 列出 / 删除安全密钥（需会话） |
| GET/POST | `/api/admin/posts` | 列表（含草稿）/ 创建 |
| GET/PUT/DELETE | `/api/admin/posts/{id}` | 详情 / 更新 / 删除 |
| POST | `/api/admin/posts/{id}/toggle-publish` | 快速切换发布状态 |
| POST | `/api/admin/preview` | Markdown → HTML 预览 |
| GET | `/api/admin/stats` | 仪表盘统计 |
| POST | `/api/admin/password` | 修改密码（吊销其它会话） |
| GET/PUT | `/api/admin/settings` | 站点 / 存储 / 资料 / 社交设置 |
| GET/PUT/POST | `/api/admin/tg-proxy` · `probe` · `/api/admin/xray/install` | TG 代理与 Xray |
| GET | `/api/admin/storage/stats` · `jobs` · POST `preflight` · `migrate` | 存储统计与迁移任务 |
| POST | `/api/admin/uploads` · GET `/api/media/{name}` | 媒体上传 / 解密读取 |
| GET/PUT/POST | `/api/admin/domain` · `preview` · `apply` | 域名与 Nginx/HTTPS 应用 |

错误响应统一为 `{"error": "…"}`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `BIND` | `127.0.0.1:8080` | 监听地址（Nginx 反代到此） |
| `DATABASE_URL` | `sqlite:blog.db` | SQLite 连接串 |
| `STATIC_DIR` | `docs` | 静态文件根目录 |
| `UPLOAD_DIR` | `data/uploads` | 加密媒体目录 |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | 对外基础地址（RSS 用；也是安全密钥的 RP 域名，IP 则安全密钥禁用） |
| `SITE_NAME` | `我的博客` | 站点名（`--name` 可设置） |
| `COOKIE_SECURE` | `false` | HTTPS 时为 `true` |
| `ADMIN_PASSWORD` | — | 仅首次启动写入（≥8 位），用完即可删 |
| `RESET_ADMIN_PASSWORD` | — | 设置后启动即重置管理员密码 |
| `SECRET_FILE` | `<upload_dir>/../secret.key` | 内容加密主密钥位置（0600，可指向独立挂载点） |
| `BLOG_CACHE_MAX_MB` | 自动 | TG 模式本机密文缓存上限（16–4096） |
| `BLOG_VAULT_MAX_MB` | `10` | vault.jsonl 轮转阈值（1–100） |
| `GOLANG_LOG` | `info` | Go 后端日志级别（Node 后端忽略） |

## 路线图

- [x] 文章 CRUD / Markdown 实时预览 / 标签 / 分类 / 全文搜索（FTS5）/ RSS / 浏览量
- [x] 匿名点赞（指纹 + IP 双去重）
- [x] 图片上传与加密媒体存储（磁盘 / Telegram 双模式 + 双向迁移）
- [x] Go 与 Node.js 双后端（部署可选、数据互通）
- [x] 安全密钥登录（WebAuthn / FIDO2）
- [ ] 评论（按篇开关）
- [ ] 多账号 / 角色、操作审计日志

## License

MIT
