/**
 * 霓光博客 · 预览模式（GitHub Pages 演示）数据
 * 静态托管下没有后端，前台/后台会回落到这里的数据，仅供界面验收，不会持久化。
 */

export const DEMO_POSTS = [
  {
    id: 3,
    slug: 'glassmorphism-m3-design',
    title: '毛玻璃 × Material You：霓光博客的设计语言',
    excerpt: '从 M3 的色调板到 backdrop-filter 的性能边界，完整记录这套“极光玻璃”界面的设计取舍。',
    tags: ['设计', '前端'],
    published: true,
    view_count: 1284,
    created_at: '2026-11-20 09:00:00',
    updated_at: '2026-11-28 14:30:00',
    published_at: '2026-11-20 09:30:00',
    content_md: '# 毛玻璃 × Material You\n\nMaterial You（M3）提供了一套以 **调色板** 和 **动态色彩** 为核心的设计令牌，glassmorphism 则通过 `backdrop-filter` 带来层次感。\n\n## 为什么是 glass + M3\n\n- M3 的圆角（12/16/28px）与半透明表面天然兼容\n- 衬线标题（Roboto Serif）+ 无衬线正文，阅读体验接近 Notion / Linear\n\n> 好的界面不是加得多，而是每一层都有理由存在。\n\n## 代码实现\n\n```css\n.glass {\n  background: var(--glass-bg);\n  backdrop-filter: blur(22px) saturate(1.6);\n}\n```\n\n最终效果就是你正在看的这个页面。',
    content_html: '<h1>毛玻璃 × Material You</h1><p>Material You（M3）提供了一套以 <strong>调色板</strong> 和 <strong>动态色彩</strong> 为核心的设计令牌，glassmorphism 则通过 <code>backdrop-filter</code> 带来层次感。</p><h2>为什么是 glass + M3</h2><ul><li>M3 的圆角（12/16/28px）与半透明表面天然兼容</li><li>衬线标题 + 无衬线正文，阅读体验接近 Notion / Linear</li></ul><blockquote><p>好的界面不是加得多，而是每一层都有理由存在。</p></blockquote><h2>代码实现</h2><pre><code>.glass {\n  background: var(--glass-bg);\n  backdrop-filter: blur(22px) saturate(1.6);\n}</code></pre><p>最终效果就是你正在看的这个页面。</p>',
  },
  {
    id: 2,
    slug: 'cloudflare-origin-cert-guide',
    title: 'Cloudflare 橙色云小黄云回源：三招彻底搞定',
    excerpt: 'Full / Full(Strict) / Flexible 怎么选？源站自签名证书怎么签？本文一次讲清。',
    tags: ['部署', 'Cloudflare'],
    published: true,
    view_count: 986,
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
    excerpt: 'axum + SQLite 的单二进制博客，5 美元 VPS 上内存占用 12MB。性能不是重点，重点是省心。',
    tags: ['Rust', '后端'],
    published: true,
    view_count: 2103,
    created_at: '2026-11-05 08:00:00',
    updated_at: '2026-11-09 19:40:00',
    published_at: '2026-11-05 09:00:00',
    content_md: '# 用 Rust 写博客后端\n\n一个博客后端真正需要的资源有多少？\n\n- CPU：发布文章时渲染一次 Markdown，微秒级\n- 内存：12MB（PSS），nginx 都比它胖\n- 磁盘：SQLite 单文件，备份 = 复制一个文件\n\n```bash\nps -o rss= -p $(pgrep blog-backend)\n```\n\n部署完就可以十年不用管。',
    content_html: '<h1>用 Rust 写博客后端</h1><p>一个博客后端真正需要的资源有多少？</p><ul><li>CPU：发布文章时渲染一次 Markdown，微秒级</li><li>内存：12MB（PSS），nginx 都比它胖</li><li>磁盘：SQLite 单文件，备份 = 复制一个文件</li></ul><pre><code>ps -o rss= -p $(pgrep blog-backend)</code></pre><p>部署完就可以十年不用管。</p>',
  },
  {
    id: 4,
    slug: 'draft-deploy-script-notes',
    title: '【草稿】一键部署脚本的坑位笔记',
    excerpt: 'certbot 遇到 nip.io 域名时的 rate limit、Cloudflare 下 ACME 的正确 postura……（草稿，未发布）',
    tags: ['部署'],
    published: false,
    view_count: 0,
    created_at: '2026-12-01 21:00:00',
    updated_at: '2026-12-05 22:10:00',
    published_at: null,
    content_md: '# 草稿：部署脚本笔记\n\n- LE 对每个注册域名（含 nip.io 这类公共后缀）有每周签发限制\n- Cloudflare Full 模式源站只要自签名\n\n（继续补充中……）',
    content_html: '<h1>草稿：部署脚本笔记</h1><ul><li>LE 对每个注册域名有每周签发限制</li><li>Cloudflare Full 模式源站只要自签名</li></ul><p>（继续补充中……）</p>',
  },
];

export const DEMO_TAGS = [
  { name: '部署', count: 2 },
  { name: '前端', count: 1 },
  { name: '设计', count: 1 },
  { name: 'Rust', count: 1 },
  { name: '后端', count: 1 },
  { name: 'Cloudflare', count: 1 },
];
