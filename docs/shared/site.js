/**
 * 站点配置 —— 全站名字只在这里改一处。
 *
 * 正式部署时 install.sh 的 --name 会通过 SITE_NAME 环境变量注入后端，
 * 后端 /api/health 会带回站点名，前端优先使用；
 * GitHub Pages 静态预览（没有后端）则使用下面这个默认值。
 */
export const SITE = {
  name: '我的博客',
  tagline: 'Markdown 写作、标签、搜索、RSS',
};
