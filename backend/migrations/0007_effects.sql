-- v0.3 Phase 6：文章特效（预设 / 自定义 CSS（服务端已加 .post-scope 前缀）/ 自定义 JS（iframe 沙箱执行））
ALTER TABLE posts ADD COLUMN effect_preset TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN effect_css    TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN effect_js     TEXT NOT NULL DEFAULT '';
