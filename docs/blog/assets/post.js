/**
 * 博客前台 · 文章详情页（正文 / 目录 / 代码复制 / 上一篇下一篇 / 分享 / 点赞）
 */

import { api, escapeHtml, formatDate, readingTime } from '../../shared/api.js';
import { showSnackbar, revealOnScroll, initSite } from '../../shared/ui.js';
import { initLikeButtons } from '../../shared/likes.js';
import { applyPostEffects } from '../../shared/effects.js';
import { HEALTH, page, DEMO } from './context.js';
import { fetchPost, fetchPosts } from './data.js';

/* ================= 文章详情页 ================= */
if (page === 'post') {
  const slug = new URLSearchParams(window.location.search).get('slug');
  const article = document.getElementById('postArticle');
  const errorBox = document.getElementById('postError');

  const progressBar = document.getElementById('readingProgressBar');
  const updateProgress = () => {
    const doc = document.documentElement;
    const max = doc.scrollHeight - doc.clientHeight;
    progressBar.style.width = `${max > 0 ? (doc.scrollTop / max) * 100 : 0}%`;
  };
  document.addEventListener('scroll', updateProgress, { passive: true });

  document.getElementById('backBtn')?.addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else window.location.href = './index.html';
  });

  if (!slug) {
    errorBox.hidden = false;
  } else {
    try {
      const post = await fetchPost(slug);
      renderPost(post);
      if (!DEMO) {
        api(`/api/posts/${encodeURIComponent(slug)}/view`, { method: 'POST' }).catch(() => {});
      }
    } catch (err) {
      console.error('文章加载失败', err);
      errorBox.hidden = false;
    }
  }

  function renderPost(post) {
    initSite(post.title, HEALTH?.site_name);
    document.getElementById('postTitle').textContent = post.title;
    document.getElementById('postDate').textContent = formatDate(post.published_at || post.created_at);
    document.getElementById('postReadTime').textContent = `${readingTime(post.content_md || '')} 阅读`;
    document.getElementById('postViews').textContent = String(post.view_count ?? 0);
    document.getElementById('postTags').innerHTML = [
      post.category ? `<a class="chip chip-category" href="./index.html?category=${encodeURIComponent(post.category_slug || '')}">${escapeHtml(post.category)}</a>` : '',
      ...post.tags.map((t) => `<a class="chip" href="./index.html?tag=${encodeURIComponent(t)}">${escapeHtml(t)}</a>`),
    ].join('');

    const content = document.getElementById('postContent');
    content.innerHTML = post.content_html || '<p class="muted">（正文为空）</p>';
    enhanceCodeBlocks(content);
    buildToc(content);

    // 详情页点赞按钮：绑定 slug 后交给 initLikeButtons 回显/切换
    const likeBtn = document.getElementById('postLikeBtn');
    if (likeBtn) {
      likeBtn.dataset.likeSlug = post.slug;
      likeBtn.dataset.likeCount = String(post.like_count ?? 0);
      const num = likeBtn.querySelector('[data-like-num]');
      if (num) num.textContent = String(post.like_count ?? 0);
      likeBtn.hidden = false;
    }

    article.hidden = false;
    article.classList.add('view-enter');
    try { applyPostEffects(post); } catch (e) { console.warn('特效加载失败', e); }
    updateProgress();
    renderPostNav(slug);
    initLikeButtons({ demo: DEMO });
  }

  /* 代码块复制按钮 */
  function enhanceCodeBlocks(root) {
    root.querySelectorAll('pre').forEach((pre) => {
      const btn = document.createElement('button');
      btn.className = 'copy-code-btn';
      btn.textContent = '复制';
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(pre.innerText.replace(/\n复制$/, ''));
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = '复制'; }, 1600);
        } catch {
          showSnackbar('复制失败，请手动选择代码');
        }
      });
      pre.appendChild(btn);
    });
  }

  /* 目录：取 h2/h3 生成锚点 */
  function buildToc(root) {
    const headings = [...root.querySelectorAll('h2, h3')];
    if (headings.length < 3) return;
    const tocPanel = document.getElementById('tocPanel');
    const tocList = document.getElementById('tocList');
    tocList.innerHTML = headings.map((h, i) => {
      const id = `sec-${i}`;
      h.id = id;
      const depth = h.tagName === 'H3' ? 'depth-3' : 'depth-2';
      return `<li><a class="${depth}" href="#${id}">${escapeHtml(h.textContent)}</a></li>`;
    }).join('');
    tocPanel.hidden = false;
    const links = [...tocList.querySelectorAll('a')];
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          links.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === `#${entry.target.id}`));
        }
      }
    }, { rootMargin: '-80px 0px -60% 0px', threshold: 0 });
    headings.forEach((h) => io.observe(h));
  }

  /* 上一篇 / 下一篇（基于最新列表的前 9 篇） */
  async function renderPostNav(currentSlug) {
    try {
      const { posts } = await fetchPosts({ sort: 'latest' });
      const idx = posts.findIndex((p) => p.slug === currentSlug);
      if (idx === -1) return;
      const newer = posts[idx - 1];
      const older = posts[idx + 1];
      const nav = document.getElementById('postNav');
      nav.innerHTML = `
        ${older ? `<a class="post-nav-card" href="./post.html?slug=${encodeURIComponent(older.slug)}"><small>← 上一篇</small><strong>${escapeHtml(older.title)}</strong></a>` : '<span></span>'}
        ${newer ? `<a class="post-nav-card next" href="./post.html?slug=${encodeURIComponent(newer.slug)}"><small>下一篇 →</small><strong>${escapeHtml(newer.title)}</strong></a>` : '<span></span>'}`;
    } catch { /* 静默：导航是锦上添花 */ }
  }

  /* 分享 */
  document.getElementById('shareBtn')?.addEventListener('click', async () => {
    const url = window.location.href;
    try {
      if (navigator.share) await navigator.share({ title: document.title, url });
      else {
        await navigator.clipboard.writeText(url);
        showSnackbar('链接已复制到剪贴板');
      }
    } catch { /* 用户取消分享 */ }
  });

  revealOnScroll();
}