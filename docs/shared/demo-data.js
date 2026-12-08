/**
 * 预览模式（GitHub Pages 演示）数据
 * 静态托管下没有后端，前台/后台会回落到这里的数据，仅供界面验收，不会持久化。
 */

export const DEMO_POSTS = [
  {
    id: 3,
    slug: 'glassmorphism-m3-design',
    title: 'Material You 与毛玻璃：设计取舍',
    excerpt: '从 M3 色调板到 backdrop-filter 的边界，记录这套界面的取舍。',
    tags: ['设计', '前端'],
    published: true,
    view_count: 1284,
    like_count: 42,
    category: '设计随笔',
    category_slug: 'she-ji-sui-bi',
    created_at: '2026-11-20 09:00:00',
    updated_at: '2026-11-28 14:30:00',
    published_at: '2026-11-20 09:30:00',
    content_md: '# Material You 与毛玻璃\n\nMaterial You（M3）提供了一套以 **调色板** 为核心的设计令牌，backdrop-filter 则用于少数需要层次感的地方。\n\n## 取舍\n\n- 内容卡片用 M3 实色表面，保证任何背景下的对比度\n- 毛玻璃只留给吸顶应用栏，其它地方一律去玻璃化\n- 衬线标题 + 无衬线正文\n\n> 每一层样式都要有存在的理由。\n\n## 应用栏样式\n\n```css\n.glass {\n  background: var(--glass-bg);\n  backdrop-filter: blur(14px);\n}\n```',
    content_html: '<h1>Material You 与毛玻璃</h1><p>Material You（M3）提供了一套以 <strong>调色板</strong> 为核心的设计令牌，backdrop-filter 则用于少数需要层次感的地方。</p><h2>取舍</h2><ul><li>内容卡片用 M3 实色表面，保证任何背景下的对比度</li><li>毛玻璃只留给吸顶应用栏，其它地方一律去玻璃化</li><li>衬线标题 + 无衬线正文</li></ul><blockquote><p>每一层样式都要有存在的理由。</p></blockquote><h2>应用栏样式</h2><pre><code>.glass {\n  background: var(--glass-bg);\n  backdrop-filter: blur(14px);\n}</code></pre>',
  },
  {
    id: 2,
    slug: 'cloudflare-origin-cert-guide',
    title: 'Cloudflare 橙色云回源：三种 SSL 模式',
    excerpt: 'Flexible、Full、Full (Strict) 的区别，以及源站自签名证书怎么签。',
    tags: ['部署', 'Cloudflare'],
    published: true,
    view_count: 986,
    like_count: 27,
    category: '部署运维',
    category_slug: 'bu-shu-yun-wei',
    created_at: '2026-11-12 10:00:00',
    updated_at: '2026-11-15 08:20:00',
    published_at: '2026-11-12 11:00:00',
    content_md: '# Cloudflare 橙色云回源\n\n把域名交给 Cloudflare 代理后，回源流量有三种 SSL 模式：\n\n| 模式 | 回源方式 | 源站需要 |\n| --- | --- | --- |\n| Flexible | HTTP :80 | 不需要证书 |\n| Full | HTTPS :443 | 自签名证书即可 |\n| Full (Strict) | HTTPS :443 | 受信 CA（如源站 Let\'s Encrypt） |\n\n推荐：源站装自签名证书 + Full 模式，兼顾安全和简单。',
    content_html: '<h1>Cloudflare 橙色云回源</h1><p>把域名交给 Cloudflare 代理后，回源流量有三种 SSL 模式：</p><table><thead><tr><th>模式</th><th>回源方式</th><th>源站需要</th></tr></thead><tbody><tr><td>Flexible</td><td>HTTP :80</td><td>不需要证书</td></tr><tr><td>Full</td><td>HTTPS :443</td><td>自签名证书即可</td></tr><tr><td>Full (Strict)</td><td>HTTPS :443</td><td>受信 CA</td></tr></tbody></table><p>推荐：源站装自签名证书 + Full 模式，兼顾安全和简单。</p>',
  },
  {
    id: 1,
    slug: 'why-rust-blog-backend',
    title: '用 Rust 写博客后端，真的有必要吗？',
    excerpt: 'axum + SQLite 的单二进制博客：够用，备份也方便。',
    tags: ['Rust', '后端'],
    published: true,
    view_count: 2103,
    like_count: 68,
    category: '后端开发',
    category_slug: 'hou-duan-kai-fa',
    created_at: '2026-11-05 08:00:00',
    updated_at: '2026-11-09 19:40:00',
    published_at: '2026-11-05 09:00:00',
    content_md: '# 用 Rust 写博客后端\n\n一个博客后端需要多少资源？\n\n- CPU：发布文章时渲染一次 Markdown\n- 内存：常驻占用很低\n- 磁盘：SQLite 单文件，备份就是复制一个文件\n\n```bash\nps -o rss= -p $(pgrep blog-backend)\n```',
    content_html: '<h1>用 Rust 写博客后端</h1><p>一个博客后端需要多少资源？</p><ul><li>CPU：发布文章时渲染一次 Markdown</li><li>内存：常驻占用很低</li><li>磁盘：SQLite 单文件，备份就是复制一个文件</li></ul><pre><code>ps -o rss= -p $(pgrep blog-backend)</code></pre>',
  },
  {
    id: 4,
    slug: 'draft-deploy-script-notes',
    title: '【草稿】一键部署脚本的坑位笔记',
    excerpt: 'certbot 遇到 nip.io 域名时的 rate limit、Cloudflare 下 ACME 的正确 postura……（草稿，未发布）',
    tags: ['部署'],
    published: false,
    view_count: 0,
    like_count: 0,
    category: null,
    category_slug: null,
    created_at: '2026-12-01 21:00:00',
    updated_at: '2026-12-05 22:10:00',
    published_at: null,
    content_md: '# 草稿：部署脚本笔记\n\n- LE 对每个注册域名（含 nip.io 这类公共后缀）有每周签发限制\n- Cloudflare Full 模式源站只要自签名\n\n（继续补充中……）',
    content_html: '<h1>草稿：部署脚本笔记</h1><ul><li>LE 对每个注册域名有每周签发限制</li><li>Cloudflare Full 模式源站只要自签名</li></ul><p>（继续补充中……）</p>',
  },
];

export const DEMO_CATEGORIES = [
  { name: '后端开发', slug: 'hou-duan-kai-fa', count: 1 },
  { name: '设计随笔', slug: 'she-ji-sui-bi', count: 1 },
  { name: '部署运维', slug: 'bu-shu-yun-wei', count: 1 },
];

export const DEMO_ARCHIVE = [
  { month: '2026-11', count: 3 },
];

export const DEMO_EFFECT_POST = 'glassmorphism-m3-design';

export const DEMO_TAGS = [
  { name: '部署', count: 2 },
  { name: '前端', count: 1 },
  { name: '设计', count: 1 },
  { name: 'Rust', count: 1 },
  { name: '后端', count: 1 },
  { name: 'Cloudflare', count: 1 },
];
