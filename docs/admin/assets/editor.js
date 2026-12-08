/**
 * 管理员面板 · 编辑器（标题/slug/标签/分类/特效/正文/预览/上传）
 */

import {
  api, escapeHtml, API_BASE,
} from '../../shared/api.js';
import { showSnackbar, confirmDialog } from '../../shared/ui.js';
import { DEMO, $, demoStore, bus } from './context.js';
import { DEMO_POSTS } from '../../shared/demo-data.js';
import { goSection } from './nav.js';
import { listState } from './posts.js';

/* ================================================================
   编辑器
   ================================================================ */
const editorForm = $('editorForm');
const fieldTitle = $('fieldTitle');
const fieldSlug = $('fieldSlug');
const fieldTags = $('fieldTags');
const fieldExcerpt = $('fieldExcerpt');
const fieldCategory = $('fieldCategory');
const fieldEffectPreset = $('fieldEffectPreset');
const fieldEffectCss = $('fieldEffectCss');
const fieldEffectJs = $('fieldEffectJs');
const categoryOptions = $('categoryOptions');
const fieldContent = $('fieldContent');
const fieldPublished = $('fieldPublished');

/** 分类 datalist：文章表单里输入新分类名即可自动创建 */
export async function refreshCategoryOptions() {
  if (!categoryOptions) return;
  try {
    let names = [];
    if (DEMO) {
      names = [...new Set(DEMO_POSTS.map((p) => p.category).filter(Boolean))];
    } else {
      const { categories } = await api('/api/admin/categories');
      names = (categories || []).map((c) => c.name);
    }
    categoryOptions.innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join('');
  } catch (err) {
    console.warn('分类列表加载失败', err);
  }
}
const editorHeading = $('editorHeading');
const publishBtn = $('publishBtn');
const deletePostBtn = $('deletePostBtn');
const paneWrap = document.querySelector('.editor-panes');
const previewBody = $('previewBody');
const previewPlaceholder = $('previewPlaceholder');

const editorState = { editingId: null, dirty: false, slugTouched: false, previewTimer: null };

function slugify(text) {
  let out = '';
  let lastDash = true;
  for (const ch of String(text).toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) { out += ch; lastDash = false; }
    else if (!lastDash) { out += '-'; lastDash = true; }
  }
  return out.replace(/-+$/,'').replace(/^-+/, '').slice(0, 128);
}

function setDirty(v) {
  editorState.dirty = v;
}
window.addEventListener('beforeunload', (e) => {
  if (editorState.dirty) { e.preventDefault(); e.returnValue = ''; }
});

function resetEditor() {
  editorState.editingId = null;
  editorState.slugTouched = false;
  setDirty(false);
  editorForm.reset();
  $('editorPostId').value = '';
  if (fieldCategory) fieldCategory.value = '';
  if (fieldEffectPreset) fieldEffectPreset.value = '';
  if (fieldEffectCss) fieldEffectCss.value = '';
  if (fieldEffectJs) fieldEffectJs.value = '';
  editorHeading.textContent = '写新文章';
  publishBtn.innerHTML = '发布文章';
  deletePostBtn.hidden = true;
  previewBody.hidden = true;
  previewPlaceholder.hidden = false;
  paneWrap.dataset.tab = 'edit';
  syncEditorTabs();
}

export async function openEditor(id) {
  resetEditor();
  try {
    let post;
    if (DEMO) {
      post = demoStore.get(id);
      if (!post) throw new Error('文章不存在');
      post = { category: null, effect_preset: '', effect_css: '', effect_js: '', ...post };
    } else {
      post = await api(`/api/admin/posts/${id}`);
    }
    editorState.editingId = id;
    editorState.slugTouched = true; // 编辑已有文章时不覆盖 slug
    fieldTitle.value = post.title;
    fieldSlug.value = post.slug;
    fieldTags.value = (post.tags || []).join(', ');
    fieldExcerpt.value = post.excerpt || '';
    if (fieldCategory) fieldCategory.value = post.category || '';
    if (fieldEffectPreset) fieldEffectPreset.value = post.effect_preset || '';
    if (fieldEffectCss) fieldEffectCss.value = post.effect_css || '';
    if (fieldEffectJs) fieldEffectJs.value = post.effect_js || '';
    fieldContent.value = post.content_md || '';
    fieldPublished.checked = !!post.published;
    editorHeading.textContent = '编辑文章';
    publishBtn.innerHTML = '更新文章';
    deletePostBtn.hidden = false;
    goSection('editor');
    schedulePreview(0);
  } catch (err) {
    showSnackbar(`加载文章失败：${err.message}`);
  }
}

fieldTitle.addEventListener('input', () => {
  if (!editorState.slugTouched) fieldSlug.value = slugify(fieldTitle.value);
  setDirty(true);
  schedulePreview();
});
fieldSlug.addEventListener('input', () => {
  editorState.slugTouched = fieldSlug.value.trim() !== '';
  setDirty(true);
});
[fieldTags, fieldExcerpt, fieldContent, fieldCategory, fieldEffectCss, fieldEffectJs].filter(Boolean).forEach((el) =>
  el.addEventListener('input', () => { setDirty(true); schedulePreview(); }));
fieldEffectPreset?.addEventListener('change', () => setDirty(true));
fieldPublished.addEventListener('change', () => setDirty(true));

/* —— 移动端「编辑 / 预览」切换 —— */
const tabEditBtn = $('tabEditBtn');
const tabPreviewBtn = $('tabPreviewBtn');
function syncEditorTabs() {
  const tab = paneWrap.dataset.tab || 'edit';
  tabEditBtn.classList.toggle('active', tab === 'edit');
  tabPreviewBtn.classList.toggle('active', tab === 'preview');
  tabEditBtn.setAttribute('aria-selected', String(tab === 'edit'));
  tabPreviewBtn.setAttribute('aria-selected', String(tab === 'preview'));
}
tabEditBtn.addEventListener('click', () => { paneWrap.dataset.tab = 'edit'; syncEditorTabs(); });
tabPreviewBtn.addEventListener('click', () => { paneWrap.dataset.tab = 'preview'; syncEditorTabs(); });

/* —— 实时预览（250ms 防抖） —— */
function schedulePreview(delay = 250) {
  clearTimeout(editorState.previewTimer);
  editorState.previewTimer = setTimeout(renderPreview, delay);
}

/** 预览模式（无后端）专用的迷你 Markdown 渲染器，仅供肉眼验收 */
function miniMarkdown(src) {
  const escaped = escapeHtml(src);
  const blocks = escaped.split(/\n{2,}/);
  return blocks.map((block) => {
    const b = block.trim();
    if (!b) return '';
    if (b.startsWith('```')) {
      return `<pre><code>${b.replace(/^```\w*\n?/, '').replace(/```$/, '')}</code></pre>`;
    }
    const heading = b.match(/^(#{1,4})\s+(.*)$/);
    if (heading) return `<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`;
    if (/^[-*]\s/.test(b)) {
      return `<ul>${b.split('\n').map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
    }
    return `<p>${inline(b.replace(/\n/g, '<br>'))}</p>`;
  }).join('');
  function inline(s) {
    return s
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  }
}

async function renderPreview() {
  const md = fieldContent.value.trim();
  if (!md) {
    previewBody.hidden = true;
    previewPlaceholder.hidden = false;
    return;
  }
  try {
    const html = DEMO
      ? miniMarkdown(md)
      : (await api('/api/admin/preview', { method: 'POST', body: { content_md: md } })).html;
    previewBody.innerHTML = html;
    previewBody.hidden = false;
    previewPlaceholder.hidden = true;
  } catch (err) {
    console.warn('预览失败', err);
  }
}

/* —— 提交（保存草稿 / 发布 / 更新） —— */
function parseTags(raw) {
  const seen = new Set();
  return raw.split(/[,，]/)
    .map((t) => t.trim().replace(/^#/, ''))
    .filter((t) => t && !seen.has(t) && seen.add(t))
    .slice(0, 10);
}

async function submitEditor({ forceDraft = false } = {}) {
  const title = fieldTitle.value.trim();
  if (!title) {
    showSnackbar('标题不能为空');
    fieldTitle.focus();
    return;
  }
  const payload = {
    slug: fieldSlug.value.trim() || undefined,
    title,
    excerpt: fieldExcerpt.value.trim(),
    content_md: fieldContent.value,
    tags: parseTags(fieldTags.value),
    published: forceDraft ? false : fieldPublished.checked,
    category: fieldCategory ? fieldCategory.value.trim() : undefined,
    effect_preset: fieldEffectPreset ? fieldEffectPreset.value : undefined,
    effect_css: fieldEffectCss ? fieldEffectCss.value : undefined,
    effect_js: fieldEffectJs ? fieldEffectJs.value : undefined,
  };
  try {
    let result;
    if (DEMO) {
      result = editorState.editingId
        ? demoStore.update(editorState.editingId, payload)
        : demoStore.create(payload);
    } else if (editorState.editingId) {
      result = await api(`/api/admin/posts/${editorState.editingId}`, { method: 'PUT', body: payload });
    } else {
      result = await api('/api/admin/posts', { method: 'POST', body: payload });
    }
    setDirty(false);
    editorState.slugTouched = false;
    showSnackbar(payload.published ? '已发布 🎉' : '已保存为草稿');
    resetEditor();
    bus.dispatchEvent(new CustomEvent('admin:refresh-all'));
    goSection('posts');
    return result;
  } catch (err) {
    if (err?.status === 409) {
      fieldSlug.classList.add('error');
      fieldSlug.focus();
      showSnackbar('slug 已被占用，请换一个');
    } else {
      showSnackbar(`保存失败：${err.message}`);
    }
  }
}

$('saveDraftBtn').addEventListener('click', () => submitEditor({ forceDraft: true }));
editorForm.addEventListener('submit', (e) => { e.preventDefault(); submitEditor(); });

deletePostBtn.addEventListener('click', async () => {
  if (!editorState.editingId) return;
  const post = listState.all.find((p) => p.id === editorState.editingId) || { id: editorState.editingId, title: fieldTitle.value || '这篇文章' };
  const ok = await confirmDialog({
    title: '删除文章',
    message: `确定删除《${post.title}》吗？此操作无法撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    if (DEMO) demoStore.remove(editorState.editingId);
    else await api(`/api/admin/posts/${editorState.editingId}`, { method: 'DELETE' });
    setDirty(false);
    showSnackbar('已删除');
    resetEditor();
    bus.dispatchEvent(new CustomEvent('admin:refresh-all'));
    goSection('posts');
  } catch (err) {
    showSnackbar(`删除失败：${err.message}`);
  }
});

/* ================================================================
   编辑器：图片上传（插入 Markdown）
   ================================================================ */
function escapeMdAlt(s) {
  return String(s).replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim() || '图片';
}
function insertMarkdownAtCursor(text) {
  const el = fieldContent;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.setRangeText(text, start, end, 'end');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  setDirty(true);
  schedulePreview();
  el.focus();
}

const imageFileInput = $('imageFileInput');
const videoFileInput = $('videoFileInput');
const uploadProgress = $('uploadProgress');
const uploadProgressBar = $('uploadProgressBar');

/** 字节 → 友好 MB 文案 */
function fmtMb(bytes) {
  const mb = bytes / 1024 / 1024;
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)}MB`;
}

/**
 * 图片自动压缩：按比例缩放 + JPEG 重编码，直到 ≤ targetBytes 或到达底线。
 * GIF（含动画）与 AVIF 解码失败时返回 null（不可压缩）。
 */
async function compressImageTo(file, targetBytes) {
  try {
    return await compressImageInner(file, targetBytes);
  } catch (err) {
    console.warn('图片压缩失败：', err);
    return false; // 解码/画布不可用（如 CMYK JPEG / AVIF / jsdom）—— 按「无法压缩」处理
  }
}

async function compressImageInner(file, targetBytes) {
  if (/image\/gif/i.test(file.type)) return null; // 重编会丢动画，按不可压缩处理
  const bitmap = await new Promise((resolve, reject) => {
    if (window.createImageBitmap) {
      createImageBitmap(file).then(resolve, reject);
    } else {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = reject;
      img.src = url;
    }
  }).catch(() => null);
  if (!bitmap) return null;
  const srcW = bitmap.width || bitmap.naturalWidth;
  const srcH = bitmap.height || bitmap.naturalHeight;
  if (!srcW || !srcH) return null;

  const maxDims = [2560, 1920, 1600, 1280, 1024, 800];
  const qualities = [0.85, 0.72, 0.6, 0.48, 0.36, 0.25];
  for (const maxDim of maxDims) {
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    for (const q of qualities) {
      const blob = await new Promise((resolve, reject) => {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('canvas 2d 不可用')); return; }
        ctx.drawImage(bitmap, 0, 0, w, h);
        canvas.toBlob((b) => resolve(b), 'image/jpeg', q);
      });
      if (blob && blob.size <= targetBytes) {
        const base = file.name.replace(/\.[^.]+$/, '');
        return new File([blob], `${base || 'image'}-压缩.jpg`, { type: 'image/jpeg' });
      }
    }
  }
  return null; // 压到极限仍超限
}

/**
 * 超限拦截：视频一律拦下（浏览器无法可靠重编码）；图片可压缩则先询问。
 * 返回 null = 用户取消或不可行；返回 File = 放行（可能已压缩）。
 */
async function handleOversizeMedia(file, isVideo) {
  const name = file.name || '未命名文件';
  if (isVideo) {
    await confirmDialog({
      title: '视频超过 19MB 上限，已拦下',
      message: `「${name}」有 ${fmtMb(file.size)}，超过单视频 19MB 上限（TG 存储的读取上限 20MB 决定的：超过即使上传成功，读的时候也会失败）。请先用剪映 / HandBrake / ffmpeg 把码率或分辨率降下来，再重新选择上传。`,
      confirmText: '知道了',
    });
    return null;
  }
  if (/image\/gif/i.test(file.type)) {
    await confirmDialog({
      title: 'GIF 超过 8MB 上限，已拦下',
      message: `「${name}」有 ${fmtMb(file.size)}。GIF 含动画，自动压缩会丢失动画，本助手不做。请先转成 WebP 动画或降低帧数 / 尺寸后再传。`,
      confirmText: '知道了',
    });
    return null;
  }
  const wantCompress = await confirmDialog({
    title: '图片超过 8MB 上限',
    message: `「${name}」有 ${fmtMb(file.size)}，超过图片 8MB 上限。可以自动压缩（缩放 + JPEG 重编码，通常视觉无损）后再上传 —— 要压缩吗？`,
    confirmText: '压缩并上传',
  });
  if (!wantCompress) return null;
  showSnackbar('正在压缩图片…');
  const compressed = await compressImageTo(file, 8 * 1024 * 1024);
  if (compressed === false) {
    await confirmDialog({
      title: '无法自动压缩',
      message: `「${name}」无法被浏览器解码或压缩（例如 CMYK JPEG / AVIF / 超大尺寸），已拦下。请先用系统自带预览或画图工具另存为普通 JPEG 后再上传。`,
      confirmText: '知道了',
    });
    return null;
  }
  if (!compressed) {
    await confirmDialog({
      title: '压缩后仍超限',
      message: `「${name}」压到最低档仍然超过 8MB，已拦下。建议先裁剪尺寸或转存 WebP 后再试。`,
      confirmText: '知道了',
    });
    return null;
  }
  showSnackbar(`已压缩：${fmtMb(file.size)} → ${fmtMb(compressed.size)}`);
  return compressed;
}

/** 执行实际上传（XHR，带进度与失败重试）；插入 Markdown / <video> */
function doUpload(file, isVideo, markdownFor) {
  const fd = new FormData();
  fd.append('file', file);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `${API_BASE}/api/admin/uploads`);
  xhr.withCredentials = true;
  if (uploadProgress) uploadProgress.hidden = false;
  if (uploadProgressBar) uploadProgressBar.style.width = '4%';
  xhr.upload.addEventListener('progress', (e) => {
    if (uploadProgressBar && e.lengthComputable) uploadProgressBar.style.width = `${Math.max(6, Math.round((e.loaded / e.total) * 100))}%`;
  });
  const retry = () => confirmDialog({
    title: '上传失败',
    message: isVideo ? '网络错误或服务器无响应（视频较大时常见）。重试一次？' : '网络错误或服务器无响应。重试一次？',
    confirmText: '重试',
  }).then((ok) => { if (ok) doUpload(file, isVideo, markdownFor); });
  xhr.addEventListener('load', () => {
    if (uploadProgress) uploadProgress.hidden = true;
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch { /* keep null */ }
    if (xhr.status >= 200 && xhr.status < 300 && data?.url) {
      insertMarkdownAtCursor(markdownFor(data.url));
      showSnackbar(isVideo ? '视频已插入（密文存储）' : '图片已插入（密文存储）');
    } else {
      showSnackbar(`上传失败：${data?.error || `HTTP ${xhr.status}`}`);
    }
  });
  xhr.addEventListener('error', () => { if (uploadProgress) uploadProgress.hidden = true; retry(); });
  xhr.send(fd);
}

/** 通用媒体上传（图片 ≤8MB / 视频 ≤19MB）：超限先询问，再插入 Markdown / <video> */
function bindMediaUpload({ input, kind }) {
  if (!input) return;
  const isVideo = kind === 'video';
  const maxBytes = isVideo ? 19 * 1024 * 1024 : 8 * 1024 * 1024;
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) return;
    input.value = ''; // 允许重复选择同一文件
    const alt = escapeMdAlt(file.name.replace(/\.[^.]+$/, '')) || (isVideo ? '视频' : '图片');
    const markdownFor = (url) => isVideo
      ? `\n<video controls playsinline preload="metadata" src="${url}"></video>\n`
      : `![${alt}](${url})`;

    if (DEMO) {
      if (file.size > maxBytes) {
        // 预览模式同样走一遍拦截文案，保证演示与线上一致
        handleOversizeMedia(file, isVideo).then((target) => {
          if (!target) return;
          const reader = new FileReader();
          reader.onload = () => insertMarkdownAtCursor(markdownFor(reader.result));
          reader.onerror = () => showSnackbar('读取文件失败');
          reader.readAsDataURL(target);
        });
        return;
      }
      const reader = new FileReader();
      reader.onload = () => insertMarkdownAtCursor(markdownFor(reader.result));
      reader.onerror = () => showSnackbar('读取文件失败');
      reader.readAsDataURL(file);
      return;
    }

    void (async () => {
      let target = file;
      if (file.size > maxBytes) {
        target = await handleOversizeMedia(file, isVideo);
        if (!target) return; // 被拦下或用户取消
      }
      doUpload(target, isVideo, markdownFor);
    })();
  });
}

$('insertImageBtn')?.addEventListener('click', () => imageFileInput?.click());
$('insertVideoBtn')?.addEventListener('click', () => videoFileInput?.click());
bindMediaUpload({ input: imageFileInput, kind: 'image' });
bindMediaUpload({ input: videoFileInput, kind: 'video' });

/* 列表页「编辑」按钮通过总线请求打开编辑器（避免 posts ↔ editor 循环依赖） */
bus.addEventListener('admin:open-editor', (e) => openEditor(e.detail?.id));
