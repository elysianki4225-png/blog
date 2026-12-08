//! 文章特效的服务端校验与作用域隔离（Phase 6）。
//!
//! 安全模型：
//! - 预设（effect_preset）：白名单 key，前端 /shared/effects.js 实现，无用户代码。
//! - 自定义 CSS（effect_css）：先 denylist（无 @import / @font-face / 外部 url() / position:fixed / z-index>30 等），
//!   再逐选择器加 `.post-scope` 前缀（@media/@supports 递归处理，@keyframes 原样保留），
//!   最终注入时只作用于正文容器内部，无法影响侧边栏/页眉/其它文章。
//! - 自定义 JS（effect_js）：原样存储，前端只在 `sandbox="allow-scripts"` 的
//!   srcdoc iframe 中执行（不透明源，拿不到父页 cookie/DOM；iframe 内 CSP default-src 'none'
//!   阻断一切网络请求），父页面绝不 eval。
//! - 长度上限 16KB；JS 内禁止出现 `</script`（防自闭合逃逸）。

use crate::error::AppError;

pub const MAX_CSS_LEN: usize = 16 * 1024;
pub const MAX_JS_LEN: usize = 16 * 1024;
pub const PRESETS: [&str; 8] = [
    "sakura", "fireworks", "confetti", "stars", "matrix", "fireflies", "neon", "ribbon",
];

/// 校验并归一化预设 key；空串/none 表示不启用。
pub fn validate_preset(input: Option<&str>) -> Result<String, AppError> {
    match input.map(str::trim) {
        None => Ok(String::new()),
        Some("") | Some("none") => Ok(String::new()),
        Some(p) if PRESETS.contains(&p) => Ok(p.to_string()),
        Some(p) => Err(AppError::BadRequest(format!(
            "未知特效预设「{p}」；可选：{}",
            PRESETS.join(" | ")
        ))),
    }
}

/// 校验自定义 JS（粗粒度：长度 + 禁用 </script 逃逸）。
pub fn validate_js(input: Option<&str>) -> Result<String, AppError> {
    match input {
        None => Ok(String::new()),
        Some(js) => {
            if js.len() > MAX_JS_LEN {
                return Err(AppError::BadRequest(format!("自定义 JS 不能超过 {MAX_JS_LEN} 字节")));
            }
            let lower = js.to_ascii_lowercase();
            if lower.contains("</script") {
                return Err(AppError::BadRequest("JS 中不能包含 </script".into()));
            }
            Ok(js.to_string())
        }
    }
}

/// 校验 + 加 .post-scope 作用域前缀；返回可安全注入的 CSS。
pub fn scope_css(input: Option<&str>) -> Result<String, AppError> {
    let css = match input {
        None => return Ok(String::new()),
        Some(c) => c,
    };
    if css.len() > MAX_CSS_LEN {
        return Err(AppError::BadRequest(format!("自定义 CSS 不能超过 {MAX_CSS_LEN} 字节")));
    }
    let without_comments = strip_css_comments(css);
    let scoped = scope_block(&without_comments)?;
    check_denylist(&scoped)?;
    Ok(scoped)
}

/// 去掉 CSS 注释（/* ... */ 跨行删除；基于 char 迭代，不破坏 UTF-8）。
fn strip_css_comments(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut chars = css.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '/' && chars.peek() == Some(&'*') {
            chars.next(); // 吃掉 '*'
            let mut prev = '\0';
            for c in chars.by_ref() {
                if prev == '*' && c == '/' {
                    break;
                }
                prev = c;
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// 递归处理顶层语句：普通规则加前缀，@media/@supports 递归，@keyframes 原样，其余 @ 规则拒绝。
fn scope_block(css: &str) -> Result<String, AppError> {
    let mut out = String::with_capacity(css.len() + 256);
    let mut rest = css;
    loop {
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        if rest.starts_with('@') {
            let brace = rest.find('{').ok_or_else(|| AppError::BadRequest("CSS @ 规则缺少 {".into()))?;
            let header = rest[..brace].trim().to_string();
            let lower = header.to_ascii_lowercase();
            let (inner, after) = take_block(&rest[brace..])?;
            if lower.starts_with("@media") || lower.starts_with("@supports") {
                out.push_str(&header);
                out.push_str(" {\n");
                out.push_str(&scope_block(&inner)?);
                out.push_str("}\n");
            } else if lower.starts_with("@keyframes") || lower.starts_with("@-webkit-keyframes") {
                out.push_str(&header);
                out.push_str("{\n");
                out.push_str(&inner);
                out.push_str("}\n");
            } else {
                return Err(AppError::BadRequest(format!("不支持的 CSS 规则：{header}")));
            }
            rest = after;
        } else {
            let brace = rest.find('{').ok_or_else(|| AppError::BadRequest("CSS 规则缺少 {".into()))?;
            let selectors = rest[..brace].trim();
            if selectors.is_empty() {
                return Err(AppError::BadRequest("CSS 选择器为空".into()));
            }
            let prefixed: Result<Vec<String>, AppError> = selectors
                .split(',')
                .map(|sel| {
                    let sel = sel.trim();
                    if sel.is_empty() {
                        return Err(AppError::BadRequest("CSS 选择器为空".into()));
                    }
                    Ok(format!(".post-scope {sel}"))
                })
                .collect();
            let prefixed = prefixed?;
            let (body, after) = take_block(&rest[brace..])?;
            out.push_str(&prefixed.join(",\n"));
            out.push_str(" {\n");
            out.push_str(body.trim());
            out.push_str("\n}\n");
            rest = after;
        }
    }
    Ok(out)
}

/// 从 `{` 开始截取一个平衡块，返回 (块内容, 剩余部分)。
fn take_block(from_brace: &str) -> Result<(String, &str), AppError> {
    debug_assert!(from_brace.starts_with('{'));
    let mut depth = 0i32;
    let mut end = None;
    for (i, ch) in from_brace.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(i);
                    break;
                }
            }
            _ => {}
        }
    }
    let end = end.ok_or_else(|| AppError::BadRequest("CSS 花括号不配对".into()))?;
    Ok((from_brace[1..end].to_string(), &from_brace[end + 1..]))
}

/// 黑名单兜底（对 scoping 后的结果）。
fn check_denylist(css: &str) -> Result<(), AppError> {
    let lower = css.to_ascii_lowercase();
    for banned in [
        "@import", "@font-face", "expression(", "javascript:", "vbscript:",
        "behavior:", "-moz-binding", "<", "position: fixed", "position:fixed",
    ] {
        if lower.contains(banned) {
            return Err(AppError::BadRequest(format!("CSS 包含被禁止的内容：{banned}")));
        }
    }
    // url() 只允许 data:image/ 与 # 片段
    let mut idx = 0;
    while let Some(pos) = lower[idx..].find("url(") {
        let abs = idx + pos + 4;
        let arg = lower[abs..].trim_start().trim_start_matches(['"', '\'']);
        if !(arg.starts_with("data:image/") || arg.starts_with('#')) {
            return Err(AppError::BadRequest("CSS url() 仅允许 data:image/… 或 #片段".into()));
        }
        idx = abs;
    }
    // z-index 上限 30（特效不该压过侧边栏/顶栏/弹窗）
    let mut chars = lower.char_indices().peekable();
    while let Some((i, _)) = chars.next() {
        if lower[i..].starts_with("z-index") {
            let rest = &lower[i + 7..];
            if let Some(colon) = rest.find(':') {
                let num_str: String = rest[colon + 1..]
                    .trim_start()
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                if let Ok(n) = num_str.parse::<i64>() {
                    if n > 30 {
                        return Err(AppError::BadRequest("z-index 不能超过 30".into()));
                    }
                }
            }
        }
    }
    Ok(())
}
