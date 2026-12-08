// 文章特效的服务端校验与作用域隔离（与 Go effects/effects.go 对应）。
//   - 预设：白名单 key
//   - CSS：denylist + 逐选择器加 .post-scope 前缀（@media/@supports 递归，@keyframes 原样）
//   - JS：原样存储（前端 sandbox iframe 执行），禁 </script 逃逸
//   - 长度上限 16KB
export const MAX_CSS_LEN = 16 * 1024;
export const MAX_JS_LEN = 16 * 1024;

export const PRESETS = ['sakura', 'fireworks', 'confetti', 'stars', 'matrix', 'fireflies', 'neon', 'ribbon'];

function runes(s) {
  return [...s].length;
}

// validatePreset 校验并归一化预设；空串/none → 不启用。返回 [value, errMsg]。
export function validatePreset(input) {
  if (input === undefined || input === null) return ['', ''];
  const p = String(input).trim();
  if (p === '' || p === 'none') return ['', ''];
  if (PRESETS.includes(p)) return [p, ''];
  return ['', `未知特效预设「${p}」；可选：${PRESETS.join(' | ')}`];
}

// validateJS 长度 + 禁 </script。
export function validateJS(input) {
  if (input === undefined || input === null) return ['', ''];
  const js = String(input);
  if (js.length > MAX_JS_LEN) return ['', `自定义 JS 不能超过 ${MAX_JS_LEN} 字节`];
  if (js.toLowerCase().includes('</script')) return ['', 'JS 中不能包含 </script'];
  return [js, ''];
}

function stripCSSComments(css) {
  let out = '';
  for (let i = 0; i < css.length; i++) {
    if (css[i] === '/' && css[i + 1] === '*') {
      i += 2;
      let prev = '';
      for (; i < css.length; i++) {
        const c = css[i];
        if (prev === '*' && c === '/') break;
        prev = c;
      }
    } else {
      out += css[i];
    }
  }
  return out;
}

// takeBlock 从 `{` 开始截取平衡块 → [inner, after, errMsg]。
function takeBlock(fromBrace) {
  if (!fromBrace.startsWith('{')) return ['', '', 'CSS 花括号不配对'];
  let depth = 0;
  let end = -1;
  for (let i = 0; i < fromBrace.length; i++) {
    const ch = fromBrace[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return ['', '', 'CSS 花括号不配对'];
  return [fromBrace.slice(1, end), fromBrace.slice(end + 1), ''];
}

// scopeBlock 递归处理顶层语句。
function scopeBlock(css) {
  let out = '';
  let rest = css;
  for (;;) {
    rest = rest.replace(/^[ \t\r\n]+/, '');
    if (rest === '') break;
    if (rest.startsWith('@')) {
      const brace = rest.indexOf('{');
      if (brace < 0) return ['', 'CSS @ 规则缺少 {'];
      const header = rest.slice(0, brace).trim();
      const lower = header.toLowerCase();
      const [inner, after, errMsg] = takeBlock(rest.slice(brace));
      if (errMsg !== '') return ['', errMsg];
      if (lower.startsWith('@media') || lower.startsWith('@supports')) {
        const [scoped, e2] = scopeBlock(inner);
        if (e2 !== '') return ['', e2];
        out += header + ' {\n' + scoped + '}\n';
      } else if (lower.startsWith('@keyframes') || lower.startsWith('@-webkit-keyframes')) {
        out += header + '{\n' + inner + '}\n';
      } else {
        return ['', '不支持的 CSS 规则：' + header];
      }
      rest = after;
    } else {
      const brace = rest.indexOf('{');
      if (brace < 0) return ['', 'CSS 规则缺少 {'];
      const selectors = rest.slice(0, brace).trim();
      if (selectors === '') return ['', 'CSS 选择器为空'];
      const prefixed = [];
      for (let sel of selectors.split(',')) {
        sel = sel.trim();
        if (sel === '') return ['', 'CSS 选择器为空'];
        prefixed.push('.post-scope ' + sel);
      }
      const [body, after, errMsg] = takeBlock(rest.slice(brace));
      if (errMsg !== '') return ['', errMsg];
      out += prefixed.join(',\n') + ' {\n' + body.trim() + '\n}\n';
      rest = after;
    }
  }
  return [out, ''];
}

function checkDenylist(css) {
  const lower = css.toLowerCase();
  for (const banned of [
    '@import', '@font-face', 'expression(', 'javascript:', 'vbscript:',
    'behavior:', '-moz-binding', '<', 'position: fixed', 'position:fixed',
  ]) {
    if (lower.includes(banned)) return 'CSS 包含被禁止的内容：' + banned;
  }
  // url() 只允许 data:image/ 与 # 片段
  let idx = 0;
  for (;;) {
    const pos = lower.indexOf('url(', idx);
    if (pos < 0) break;
    let abs = pos + 4;
    const arg = lower.slice(abs).replace(/^[ \t\r\n"']+/, '');
    if (!arg.startsWith('data:image/') && !arg.startsWith('#')) {
      return 'CSS url() 仅允许 data:image/… 或 #片段';
    }
    idx = abs;
  }
  // z-index 上限 30
  let i = 0;
  while (i + 7 <= lower.length) {
    const pos = lower.indexOf('z-index', i);
    if (pos < 0) break;
    const restSlice = lower.slice(pos + 7);
    const colon = restSlice.indexOf(':');
    if (colon >= 0) {
      const trimmed = restSlice.slice(colon + 1).replace(/^[ \t\r\n]+/, '');
      const m = /^\d+/.exec(trimmed);
      if (m && Number(m[0]) > 30) return 'z-index 不能超过 30';
    }
    i = pos + 7;
  }
  return '';
}

// scopeCSS 校验 + 加 .post-scope 前缀；返回 [css, errMsg]。
export function scopeCSS(input) {
  if (input === undefined || input === null) return ['', ''];
  const css = String(input);
  if (css.length > MAX_CSS_LEN) return ['', `自定义 CSS 不能超过 ${MAX_CSS_LEN} 字节`];
  const withoutComments = stripCSSComments(css);
  const [scoped, errMsg] = scopeBlock(withoutComments);
  if (errMsg !== '') return ['', errMsg];
  const denied = checkDenylist(scoped);
  if (denied !== '') return ['', denied];
  return [scoped, ''];
}
