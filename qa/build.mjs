// 前端 QA 构建：把 blog.js / admin.js 打成自包含 bundle 供 jsdom 执行。
import { build } from 'esbuild';
import { writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const root = path.dirname(fileURLToPath(import.meta.url));
const targets = [
  [path.join(root, '../docs/blog/assets/blog.js'), 'bundle-blog.js'],
  [path.join(root, '../docs/admin/assets/admin.js'), 'bundle-admin.js'],
];
for (const [entry, out] of targets) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
  });
  writeFileSync(path.join(root, out), result.outputFiles[0].text);
  console.log('built', out, result.outputFiles[0].text.length, 'bytes');
}
