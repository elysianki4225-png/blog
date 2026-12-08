# 自托管博客

**Rust (axum) 后端 + SQLite**，Material You (M3) 界面。Markdown 写作、标签、全文搜索、RSS。一条命令部署到 Ubuntu / Debian 的 VPS。

## 功能

- 文章 CRUD、Markdown 实时预览、草稿 / 发布、标签、浏览量统计
- 全文搜索（标题 / 摘要 / 正文）、RSS (`/rss.xml`)
- 亮 / 暗双主题、响应式（手机抽屉侧边栏，桌面高密度布局）
- 管理员面板：仪表盘、Markdown 写作、文章管理、修改密码、安全密钥登录（WebAuthn/FIDO2）
- argon2 密码哈希、HttpOnly 会话（7 天可吊销）、登录限流、ammonia 白名单渲染 Markdown
- 排序（最新/最热/最早）、标签/分类/按月归档过滤、匿名点赞、磁盘 ↔ TG 加密存储双向迁移（带预检与断线续跑）
- 小容量磁盘自动检测方案见 [docs/存储与迁移.md](docs/存储与迁移.md)（磁盘总量/剩余实时探测 / 预检 / 20MB 上限 / LRU 缓存 / 后台任务 / 双向「不迁移」清单）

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

目录即架构（前后端共用同一 `docs/`，无构建步骤）：

```
docs/                      # GitHub Pages 根目录，同时被后端 ServeDir 托管
  blog/
    index.html post.html   #   两个页面；assets/{blog(入口),context,data,cards,home,post}.js
  admin/
    index.html             #   单页应用；assets/{main(入口),context,auth,nav,dashboard,posts,editor,
                           #     settings-state,settings,wizard,migration}.js
  shared/                  # 两端共享：M3 设计令牌、prose.css、site.js、api.js、ui.js、demo-data.js、
                           #   likes.js、fingerprint.js、effects.js、accent.js
backend/                   # Rust 后端（axum + sqlx/SQLite）
  src/
    main.rs state.rs config.rs error.rs models.rs      # 启动 / 状态 / 配置 / 错误 / DTO
    db.rs crypto.rs markdown.rs effects.rs storage.rs  # 数据层 / AES-256-GCM / Markdown / 文章特效 / 存储
    domain.rs settings.rs                              # Nginx 域名应用（纯逻辑）/ 站点设置（meta 表）
    modules/                                           # HTTP 路由层（薄）
      posts.rs meta.rs likes.rs migrate.rs             #   公开 API / 标签归档 / 点赞 / 存储迁移
      settings.rs uploads.rs domain.rs                 #   站点设置 / 图片上传+媒体读取 / 域名应用
      admin/                                           #   管理端按领域拆分
        session.rs posts.rs categories.rs stats.rs password.rs helpers.rs
  migrations/            #   0001..0008 自动迁移
deploy/install.sh        # 一键部署脚本（Ubuntu / Debian）
qa/                      # jsdom 前端验收（CI 跑 34 项）
```

## 一键部署

```bash
curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh | sudo bash
```

脚本会依次：装依赖（nginx / certbot / gcc / sqlite3）→ 装 Rust（如无）→ 拉取源码 → `cargo build --release` → 创建 `blog` 系统用户 → 写入 systemd 服务 → 配置 Nginx 反代 → 按模式配置 HTTPS → 健康检查 → 输出地址（`--admin-password` 指定时写入 `/root/blog-credentials.txt`；未指定则**首次进入 /admin 时自选**，见下）。全程带进度条（`█░` 8 步 + 百分比），编译/apt 等长步骤会原地刷新已用时，不会看起来像卡死。

**首次进入 /admin 的两个选择**（全新安装且未指定 `--admin-password` 时）：
1. **不设置密码，直接进入** —— 马上开始写博客；顶部会<strong>持续显示「未设置管理员密码」不安全横幅</strong>，「设置 → 修改密码」卡片也会切换为一键设置入口；补设后横幅即消失。
2. **自动生成密码（推荐）** —— 面板生成一枚 20 位强密码并**只显示这一次**（记得复制保存）；之后按普通密码登录。忘记密码可 `Wu` → 8 重置或 `RESET_ADMIN_PASSWORD=新密码` 重启服务。

**已安装过时**（存在 `/opt/blog`、`blog-backend`、`blog` 服务或数据目录）会先询问：`1) 更新`（推荐，保留数据与配置）还是 `2) 卸载后全新安装`（再确认是否删除数据目录）；非交互（`-y`）默认更新，绝不会自动删除数据。全新 VPS 则直接进入安装流程。交互等待默认 180 秒，超时按安全默认值继续。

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
- 上传超限（两种模式一致）：图片 &gt; 8MB、视频 &gt; 19MB 会被**拦下并询问**；图片若可压缩，会先问「要不要压缩」（缩放 + JPEG 重编码，通常视觉无损）；GIF 因会丢动画不自动压缩；视频浏览器无法可靠重编码，超限只能拦下（先用剪映 / HandBrake / ffmpeg 降码率）；上传失败会问是否重试。上游读取上限 20MB（TG getFile），所以视频压到 19MB 以下才能安全读取。

**Telegram 代理（设置 → Telegram 代理）**：境内 VPS 直连 TG 常被墙，此卡片只影响**后端发往 TG 的流量**（访客不受影响）。部署脚本会探测服务器位置（大陆/境外）与 TG 直连情况，检测到异常时管理面板会提示。可选：直连 / SOCKS5 / HTTP(S)（地址支持 `user:pass@`，必须带端口）/ **Xray**（本机回环 SOCKS → 你自己的境外节点，vless/vmess 分享链接；安装前需勾选法律免责声明，卸载随时可做）。Xray 仅按需安装，卸载不影响其它配置。

### 常用参数

```bash
sudo bash install.sh --domain blog.example.com          # 指定域名
sudo bash install.sh --domain blog.example.com --cf yes # 套了 Cloudflare 橙色云
sudo bash install.sh --name '我的博客'                    # 指定站点名
sudo bash install.sh --nip yes                          # 无域名，用随机 nip.io
sudo bash install.sh --admin-password '你的密码'         # 首次部署指定密码（≥8 位；不指定则首次进入 /admin 自选）
sudo bash install.sh --reset-password '新密码'           # 重置管理员密码
sudo bash install.sh --uninstall                        # 保留卸载：拆掉程序/服务/Nginx 站点；保留数据库、上传、配置
sudo bash install.sh --uninstall --purge                # 干净卸载：按安装快照删除一切并把系统还原到安装前状态
sudo bash install.sh --update                           # 已安装时直接更新（保留数据与配置）
sudo bash install.sh --reinstall [--purge]              # 先卸载再全新安装（数据默认保留）
sudo bash install.sh -y                                 # 全默认（nip.io 模式）
```

脚本幂等：可重复执行（已克隆则 `git pull` 升级 + 重启服务）。

## 安全密钥登录（WebAuthn / FIDO2）

管理员面板支持像 Google 安全密钥那样的**免密码登录**，手机和电脑都能用（同一套 WebAuthn/FIDO2 协议）：

- **电脑**：Windows Hello（人脸/指纹/PIN）、macOS Touch ID、Chrome/Edge 的内置口令、任意 FIDO2 硬件密钥（YubiKey、飞天、Titan 等）
- **手机**：iOS/Android 上本机注册的通行密钥（Face ID / 指纹 / 屏幕锁），或插在手机上的硬件密钥

使用方法：

1. 先用密码（或首次进入方式）登录后台 → 「设置 → 安全密钥」
2. 填一个备注（如「我的手机」「YubiKey 5C」），点「＋ 注册新的安全密钥」，按浏览器提示验证（指纹/人脸/PIN/触碰密钥）
3. 退出后，登录页点「使用安全密钥登录」即可免密码进入；可以注册多枚（建议手机 + 电脑各一枚，互为备份）
4. 不用某枚密钥时，在同一卡片里「删除」即可；删掉后立刻失效

细节与说明：

- 注册/删除需要**已登录会话**（别人无法把自己的密钥塞进你的账号）；登录接口公开，但与密码登录共用同一套限流（5 分钟 30 次失败）
- 每枚密钥只保存**公钥**等验证材料（私钥永远不出你的设备）；凭据落在 `webauthn_credentials` 表
- 密钥绑定到站点域名（Relying Party ID = `PUBLIC_BASE_URL` 的域名）：换域名后旧密钥不可用，需要重新注册
- 安全密钥未启用的条件：`PUBLIC_BASE_URL` 不是域名（例如直接用 IP 访问）。此时登录页按钮自动**隐藏**、注册接口给出中文提示、面板其余功能不受影响
- 密钥丢失又删光了？密码仍然可用；都忘了就 `Wu` → 8 重置密码

## 服务器快照与卸载

部署时会在 **安装前** 记录一份服务器快照（`/var/log/blog-snapshots.jsonl` + `/etc/blog/snapshots/pre-pkgs.txt`：dpkg 包清单、nginx 默认站点是否启用、现有包、用户、安装目录等基线），**安装后** 再记一份（新带入的包、创建的全部路径、域名、模式）。干净卸载（`--uninstall --purge`）依据该快照删除博客专属内容并还原系统：

- 删除 systemd 服务、Nginx 站点（若安装前有默认站点则恢复）、`/opt/blog`、`/var/lib/blog`、`/etc/blog`、`/usr/local/bin/blog-backend|Wu|blog-doctor|blog-domain-apply`、自签/LE 证书（LE 域名证书默认删除，交互下可保留）、凭据文件、部署/快照日志、journald 上限
- **apt 包默认不动**（可能多个程序共用，交互下询问才 purge 新带入的包）；dpkg 快照可用于事后核对
- 移除 `blog` 系统用户

## Wu 控制台

部署完成后，VPS 上输入 **`Wu`** 回车即进入管理控制台（root）：

```
Wu            # 进入菜单
Wu status     # 状态：服务/健康/端口/磁盘
Wu doctor     # 自检并自动修复（见下）
Wu logs       # 查看日志（选格式）
Wu snapshot   # 查看部署快照
Wu restart    # 重启博客服务
Wu uninstall keep|clean   # 保留卸载 / 干净卸载（clean 会要求输入 YES 确认）
```

菜单里可以：状态与健康检查、查看日志（**后端 journald / 部署日志 / nginx 错误日志 / 快照 / vault.jsonl** × **最近 100/500 行、仅错误警告、关键词不分大小写、实时 follow**）、**自检自愈**（10 项：服务/健康/nginx 语法/端口/磁盘/journald 上限/vault 轮转/权限/SQLite `quick_check`/证书有效期/快照核对，多数问题自动修复）、**更新**（`git pull && build && restart`）、**快照**、**卸载**（保留 / 干净）、**重置管理员密码**。

## 日志上限（防止写满磁盘）

- `journalctl`：`/etc/systemd/journald.conf.d/50-blog.conf` 限制 `SystemMaxUse=64M`（部署时自动写入并 vacuum）
- 部署/apt/cargo 日志：`/var/log/blog-deploy*.log` 超过 4MB 自动截断保留末尾 2MB
- 快照 `blog-snapshots.jsonl`：内置 5MB 自截断
- `vault.jsonl`（TG 迁移流水）：后端自动轮转到 `vault.jsonl.1`，阈值 `BLOG_VAULT_MAX_MB`（MB，默认 10，范围 1–100）
- `blog-doctor` 每次自检会顺带 vacuum journald 并截断超限日志

> 如果 GitHub 不可达，可先在任意机器下载本仓库，再 `sudo bash deploy/install.sh`。
> 忘记管理员密码：VPS 执行 `Wu` → 8 重置，或 `RESET_ADMIN_PASSWORD=新密码` 重启服务后即可用新密码登录。

## 站点名字

名字**不写死**在任何模板里，改一处即可：

- `docs/shared/site.js` 里的 `SITE.name` —— 前端显示回退值（Pages 试用界面）
- 部署时用 `--name '博客名'` —— 写入后端环境变量 `SITE_NAME`，RSS 标题和 `/api/health` 都会带回这个名字，前端**优先用后端返回的名字**，因此正式部署用 `--name` 一处即可同时改前后台
- GitHub Pages 静态预览没有后端，使用 `site.js` 里的默认值

## 本地开发

```bash
# 1) 前端：任意静态服务器即可预览（走内置演示数据）
python3 -m http.server -d docs 8000
# 打开 http://localhost:8000

# 2) 后端（需要 Rust）
cd backend
STATIC_DIR=../docs DATABASE_URL=sqlite:/tmp/blog-dev.db cargo run
# 打开 http://localhost:8080/          → 博客前台（真实数据）
# 打开 http://localhost:8080/admin     → 管理员面板
```

本地首次启动若未设 `ADMIN_PASSWORD`，`/admin` 会进入「无密码通道」：首次进入可选不设密码直接进（持续不安全横幅）或自动生成密码；也可以 `ADMIN_PASSWORD=dev-password-123 cargo run` 直接指定。

> 本地体验安全密钥：用 `http://localhost:8080` 访问即可（`localhost` 是安全上下文，浏览器允许 WebAuthn）；用局域网 IP 访问则不行。

## GitHub Pages 预览

`main` 分支的 `/docs` 目录可直接由 **GitHub Pages** 托管，用于肉眼验收界面。

本仓库 Pages 源为 `main` /（根目录），根路径 `/index.html` 自动跳转到 `/docs/`；也可以把源改为 `main` / `/docs`。

Pages 是**纯静态**环境，没有后端，两个界面自动进入**预览模式**：

- 博客前台 / 管理员面板显示「预览模式」提示条
- 管理员面板**任意密码都能登录**，增删改查只在内存里生效（刷新即还原）
- 进入时同样展示「首次进入」双选项：不设密码（持续显示不安全横幅）/ 自动生成 20 位演示密码（一次性弹窗，仅演示），或点「已有密码？直接登录」
- 追加 `?api=https://你的域名` 可让静态页面直接联调真实后端

> 正式部署后不需要 Pages：`/` 就是博客前台，`/admin` 就是管理员面板。

## API 速查

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（含 `site_name`） |
| GET | `/api/posts?q=&tag=&page=` | 已发布文章分页（每页 9 篇） |
| GET | `/api/posts/{slug}` | 文章详情（HTML 已渲染并消毒） |
| POST | `/api/posts/{slug}/view` | 浏览量 +1 |
| GET | `/api/tags` | 标签及文章数 |
| GET | `/rss.xml` | RSS 2.0 |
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

错误响应统一为 `{"error": "…"}`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `BIND` | `127.0.0.1:8080` | 监听地址（Nginx 反代到此） |
| `DATABASE_URL` | `sqlite:blog.db` | SQLite 连接串 |
| `STATIC_DIR` | `docs` | 静态文件根目录 |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | 对外基础地址（RSS 用；也是安全密钥的 Relying Party 域名，用 IP 则安全密钥自动禁用） |
| `SITE_NAME` | `我的博客` | 站点名（`--name` 可设置） |
| `COOKIE_SECURE` | `false` | HTTPS 时为 `true` |
| `ADMIN_PASSWORD` | — | 仅首次启动写入（≥8 位），用完即可删 |
| `RESET_ADMIN_PASSWORD` | — | 设置后启动即重置管理员密码 |
| `RUST_LOG` | `info` | 日志级别 |

## 路线图

- [x] 文章 CRUD / Markdown 实时预览 / 标签 / 全文搜索 / RSS / 浏览量
- [x] GitHub Pages 预览（自动回落演示数据）
- [ ] 评论（按篇开关）、点赞
- [ ] 全文索引（SQLite FTS5）
- [ ] 图片上传（本地 `media/` + Nginx 直出）
- [ ] 多账号 / 角色、操作审计日志

## License

MIT
