// Package markdown Markdown → 安全的 HTML。
//
// 渲染用 goldmark（表格/脚注/删除线/任务列表/标题属性），
// 消毒用 bluemonday UGC 白名单（去掉 script/style/on* 等危险内容，
// 保留博客常用标签 + 受限的 <video>）。
// <video> 只用于嵌入站内 /api/media/<sha> 媒体（密文），不允许任意外链脚本执行。
// 与 Rust 版（pulldown-cmark + ammonia）共用同一语义：
//
//	raw HTML 透传后统一消毒；相对 URL 放行（UGCPolicy 已 AllowRelativeURLs）。
package markdown

import (
	"bytes"
	"regexp"
	"sync"

	"github.com/microcosm-cc/bluemonday"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/renderer/html"
)

// videoSrcRE video.src 仅允许站内 /api/media/<sha>.<ext>（与 Rust attribute_filter 一致）。
var videoSrcRE = regexp.MustCompile(`^/api/media/[A-Za-z0-9._/-]+$`)

var (
	mdOnce   sync.Once
	mdEngine goldmark.Markdown

	policyOnce sync.Once
	policy     *bluemonday.Policy
)

func engine() goldmark.Markdown {
	mdOnce.Do(func() {
		mdEngine = goldmark.New(
			// Rust pulldown-cmark: ENABLE_TABLES + ENABLE_FOOTNOTES + ENABLE_STRIKETHROUGH
			// + ENABLE_TASKLISTS + ENABLE_HEADING_ATTRIBUTES（无 linkify，裸 URL 不自动成链）
			goldmark.WithExtensions(
				extension.Table,
				extension.Footnote,
				extension.Strikethrough,
				extension.TaskList,
			),
			goldmark.WithParserOptions(
				parser.WithHeadingAttribute(), // {#id .class} 标题属性
			),
			goldmark.WithRendererOptions(
				html.WithUnsafe(), // raw HTML 透传，交给 bluemonday 消毒（对齐 ammonia 管线）
			),
		)
	})
	return mdEngine
}

func sanitizer() *bluemonday.Policy {
	policyOnce.Do(func() {
		p := bluemonday.UGCPolicy()
		// <video src controls playsinline preload width height>（src 单独限 pattern）
		p.AllowAttrs("controls", "playsinline", "preload", "width", "height").OnElements("video")
		p.AllowAttrs("src").Matching(videoSrcRE).OnElements("video")
		policy = p
	})
	return policy
}

// Render 渲染 Markdown → 安全 HTML（管理端预览与公开页面共用，所见即所得）。
func Render(md string) string {
	var buf bytes.Buffer
	if err := engine().Convert([]byte(md), &buf); err != nil {
		return ""
	}
	return sanitizer().Sanitize(buf.String())
}
