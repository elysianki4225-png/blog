//! Markdown → 安全的 HTML。
//! 渲染用 pulldown-cmark，消毒用 ammonia（白名单），
//! 管理端预览和公开页面共用同一条管线，保证所见即所得。

use pulldown_cmark::{html, Options, Parser};

pub fn render_markdown(md: &str) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_FOOTNOTES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_HEADING_ATTRIBUTES);

    let parser = Parser::new_ext(md, options);
    let mut rendered = String::with_capacity(md.len() * 2);
    html::push_html(&mut rendered, parser);

    // 白名单消毒：去掉 script/style/on* 等危险内容，保留博客常用标签 + 受限的 <video>。
    // <video> 只用于嵌入站内 /api/media/<sha> 媒体（密文），不允许任意外链脚本执行。
    ammonia::Builder::default()
        .add_tags(&["video"])
        .add_tag_attributes("video", &["src", "controls", "playsinline", "preload", "width", "height"])
        .attribute_filter(|tag, attr, value| {
            // 自定义属性：与默认策略叠加，但只放行站内 /api/media/<sha>.<ext> 的
            // <video src>，其它一律交回 ammonia 默认处理。
            if tag == "video" && attr == "src" {
                let ok = value.starts_with("/api/media/")
                    && value["/api/media/".len()..]
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == '/');
                return if ok { Some(std::borrow::Cow::Borrowed(value)) } else { None };
            }
            Some(std::borrow::Cow::Borrowed(value))
        })
        .clean(&rendered)
        .to_string()
}
