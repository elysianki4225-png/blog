// Markdown → 安全 HTML（marked + sanitize-html，语义对齐 Go goldmark+bluemonday / Rust pulldown+ammonia）。
//   - GFM：表格 / 删除线 / 任务列表（marked 内置）
//   - raw HTML 透传后统一消毒；video.src 仅允许站内 /api/media/<sha>
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

marked.setOptions({
  gfm: true,
  breaks: false,
  pedantic: false,
});

// video.src 仅允许站内媒体（与 Go videoSrcRE 一致）。
const VIDEO_SRC_RE = /^\/api\/media\/[A-Za-z0-9._/-]+$/;

const SANITIZE_OPTIONS = {
  allowedTags: [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'p', 'br', 'hr', 'blockquote', 'pre', 'code', 'kbd', 'samp', 'var',
    'em', 'strong', 'del', 's', 'strike', 'ins', 'mark', 'small', 'sub', 'sup', 'u', 'span',
    'a', 'img',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'input', // 任务列表复选框
    'video', 'figure', 'figcaption', 'abbr', 'cite', 'q', 'time',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'rel', 'target'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    code: ['class'],
    pre: ['class'],
    span: ['class'],
    div: ['class'],
    h1: ['id', 'class'], h2: ['id', 'class'], h3: ['id', 'class'],
    h4: ['id', 'class'], h5: ['id', 'class'], h6: ['id', 'class'],
    li: ['id', 'class', 'start'],
    ul: ['class', 'start'],
    ol: ['class', 'start'],
    input: ['type', 'checked', 'disabled'],
    video: ['src', 'controls', 'playsinline', 'preload', 'width', 'height', 'poster'],
    td: ['colspan', 'rowspan', 'align'],
    th: ['colspan', 'rowspan', 'align'],
    col: ['span'],
    table: ['class'],
    blockquote: ['class'],
    q: ['cite'],
    time: ['datetime'],
    abbr: ['title'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https'] },
  allowProtocolRelative: false,
  transformTags: {
    video: (tagName, attribs) => {
      const src = attribs.src || '';
      if (!VIDEO_SRC_RE.test(src)) {
        delete attribs.src; // 非站内媒体 → 去掉 src（保留 controls 等）
      }
      return { tagName, attribs };
    },
    a: (tagName, attribs) => {
      const href = attribs.href || '';
      if (/^\s*javascript:/i.test(href) || /^\s*data:/i.test(href)) {
        delete attribs.href;
      }
      return { tagName, attribs };
    },
    input: (tagName, attribs) => {
      if (attribs.type !== 'checkbox') return { tagName: 'span', attribs: {} };
      return { tagName, attribs };
    },
  },
  disallowedTagsMode: 'discard',
};

// render 渲染 Markdown → 安全 HTML（管理端预览与公开页共用）。
export function render(md) {
  try {
    const html = marked.parse(md || '');
    return sanitizeHtml(html, SANITIZE_OPTIONS);
  } catch {
    return '';
  }
}
