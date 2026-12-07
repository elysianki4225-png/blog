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

    // 白名单消毒：去掉 script/style/on* 等危险内容，保留博客常用标签。
    ammonia::clean(&rendered)
}
