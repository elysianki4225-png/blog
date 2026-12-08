// Package effects 文章特效的服务端校验与作用域隔离（对应 Rust backend/src/effects.rs）。
//
// 安全模型：
//   - 预设（effect_preset）：白名单 key，前端 /shared/effects.js 实现，无用户代码。
//   - 自定义 CSS（effect_css）：denylist（无 @import / @font-face / 外部 url() /
//     position:fixed / z-index>30 等），再逐选择器加 `.post-scope` 前缀
//     （@media/@supports 递归，@keyframes 原样），只作用于正文容器内部。
//   - 自定义 JS（effect_js）：原样存储，前端在 sandbox iframe 中执行。
//   - 长度上限 16KB；JS 内禁止出现 `</script`（防自闭合逃逸）。
package effects

import (
	"fmt"
	"strconv"
	"strings"
)

// 上限（与 Rust 一致）。
const (
	MaxCSSLen = 16 * 1024
	MaxJSLen  = 16 * 1024
)

// Presets 白名单（实现见前端 docs/shared/effects.js）。
var Presets = []string{
	"sakura", "fireworks", "confetti", "stars", "matrix", "fireflies", "neon", "ribbon",
}

// ValidatePreset 校验并归一化预设 key；空串/none 表示不启用。
// 返回 (归一化值, 错误文案)。
func ValidatePreset(input *string) (string, string) {
	if input == nil {
		return "", ""
	}
	p := strings.TrimSpace(*input)
	if p == "" || p == "none" {
		return "", ""
	}
	for _, k := range Presets {
		if p == k {
			return p, ""
		}
	}
	return "", fmt.Sprintf("未知特效预设「%s」；可选：%s", p, strings.Join(Presets, " | "))
}

// ValidateJS 校验自定义 JS（长度 + 禁用 </script 逃逸）。
func ValidateJS(input *string) (string, string) {
	if input == nil {
		return "", ""
	}
	js := *input
	if len(js) > MaxJSLen {
		return "", fmt.Sprintf("自定义 JS 不能超过 %d 字节", MaxJSLen)
	}
	if strings.Contains(strings.ToLower(js), "</script") {
		return "", "JS 中不能包含 </script"
	}
	return js, ""
}

// ScopeCSS 校验 + 加 .post-scope 作用域前缀；返回可安全注入的 CSS。
func ScopeCSS(input *string) (string, string) {
	if input == nil {
		return "", ""
	}
	css := *input
	if len(css) > MaxCSSLen {
		return "", fmt.Sprintf("自定义 CSS 不能超过 %d 字节", MaxCSSLen)
	}
	withoutComments := stripCSSComments(css)
	scoped, errMsg := scopeBlock(withoutComments)
	if errMsg != "" {
		return "", errMsg
	}
	if errMsg := checkDenylist(scoped); errMsg != "" {
		return "", errMsg
	}
	return scoped, ""
}

// stripCSSComments 去掉 CSS 注释（/* ... */ 跨行删除）。
func stripCSSComments(css string) string {
	var out strings.Builder
	out.Grow(len(css))
	runes := []rune(css)
	for i := 0; i < len(runes); i++ {
		if runes[i] == '/' && i+1 < len(runes) && runes[i+1] == '*' {
			i += 2 // 吃掉 '*'
			prev := rune(0)
			for ; i < len(runes); i++ {
				c := runes[i]
				if prev == '*' && c == '/' {
					break
				}
				prev = c
			}
		} else {
			out.WriteRune(runes[i])
		}
	}
	return out.String()
}

// scopeBlock 递归处理顶层语句：普通规则加前缀，@media/@supports 递归，
// @keyframes 原样，其余 @ 规则拒绝。
func scopeBlock(css string) (string, string) {
	var out strings.Builder
	rest := css
	for {
		rest = strings.TrimLeft(rest, " \t\r\n")
		if rest == "" {
			break
		}
		if strings.HasPrefix(rest, "@") {
			brace := strings.Index(rest, "{")
			if brace < 0 {
				return "", "CSS @ 规则缺少 {"
			}
			header := strings.TrimSpace(rest[:brace])
			lower := strings.ToLower(header)
			inner, after, errMsg := takeBlock(rest[brace:])
			if errMsg != "" {
				return "", errMsg
			}
			switch {
			case strings.HasPrefix(lower, "@media") || strings.HasPrefix(lower, "@supports"):
				out.WriteString(header)
				out.WriteString(" {\n")
				scoped, errMsg := scopeBlock(inner)
				if errMsg != "" {
					return "", errMsg
				}
				out.WriteString(scoped)
				out.WriteString("}\n")
			case strings.HasPrefix(lower, "@keyframes") || strings.HasPrefix(lower, "@-webkit-keyframes"):
				out.WriteString(header)
				out.WriteString("{\n")
				out.WriteString(inner)
				out.WriteString("}\n")
			default:
				return "", "不支持的 CSS 规则：" + header
			}
			rest = after
		} else {
			brace := strings.Index(rest, "{")
			if brace < 0 {
				return "", "CSS 规则缺少 {"
			}
			selectors := strings.TrimSpace(rest[:brace])
			if selectors == "" {
				return "", "CSS 选择器为空"
			}
			var prefixed []string
			for _, sel := range strings.Split(selectors, ",") {
				sel = strings.TrimSpace(sel)
				if sel == "" {
					return "", "CSS 选择器为空"
				}
				prefixed = append(prefixed, ".post-scope "+sel)
			}
			body, after, errMsg := takeBlock(rest[brace:])
			if errMsg != "" {
				return "", errMsg
			}
			out.WriteString(strings.Join(prefixed, ",\n"))
			out.WriteString(" {\n")
			out.WriteString(strings.TrimSpace(body))
			out.WriteString("\n}\n")
			rest = after
		}
	}
	return out.String(), ""
}

// takeBlock 从 `{` 开始截取一个平衡块，返回 (块内容, 剩余部分, 错误)。
func takeBlock(fromBrace string) (string, string, string) {
	if !strings.HasPrefix(fromBrace, "{") {
		return "", "", "CSS 花括号不配对"
	}
	depth := 0
	end := -1
	for i, ch := range fromBrace {
		switch ch {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				end = i
				break
			}
		}
		if end >= 0 {
			break
		}
	}
	if end < 0 {
		return "", "", "CSS 花括号不配对"
	}
	return fromBrace[1:end], fromBrace[end+1:], ""
}

// checkDenylist 黑名单兜底（对 scoping 后的结果）。
func checkDenylist(css string) string {
	lower := strings.ToLower(css)
	for _, banned := range []string{
		"@import", "@font-face", "expression(", "javascript:", "vbscript:",
		"behavior:", "-moz-binding", "<", "position: fixed", "position:fixed",
	} {
		if strings.Contains(lower, banned) {
			return "CSS 包含被禁止的内容：" + banned
		}
	}
	// url() 只允许 data:image/ 与 # 片段
	idx := 0
	for {
		pos := strings.Index(lower[idx:], "url(")
		if pos < 0 {
			break
		}
		abs := idx + pos + 4
		arg := strings.TrimLeft(lower[abs:], " \t\r\n\"'")
		if !strings.HasPrefix(arg, "data:image/") && !strings.HasPrefix(arg, "#") {
			return "CSS url() 仅允许 data:image/… 或 #片段"
		}
		idx = abs
	}
	// z-index 上限 30（特效不该压过侧边栏/顶栏/弹窗）
	for i := 0; i+7 <= len(lower); i++ {
		if strings.HasPrefix(lower[i:], "z-index") {
			rest := lower[i+7:]
			if colon := strings.Index(rest, ":"); colon >= 0 {
				// Rust: trim_start 后 take_while(is_ascii_digit)
				trimmed := strings.TrimLeft(rest[colon+1:], " \t\r\n")
				digits := ""
				for _, c := range trimmed {
					if c >= '0' && c <= '9' {
						digits += string(c)
					} else {
						break
					}
				}
				if digits != "" {
					if n, err := strconv.ParseInt(digits, 10, 64); err == nil && n > 30 {
						return "z-index 不能超过 30"
					}
				}
			}
		}
	}
	return ""
}
