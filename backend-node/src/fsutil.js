// 文件系统小工具（原子写、存在性检查）。
import fs from 'node:fs';

// fileExists 路径是否存在（含文件/目录）。
export function fileExists(p) {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

// writePrivate 以指定权限原子写文件（tmp + chmod + rename）。
export function writePrivate(fp, content, mode) {
  const tmp = `${fp}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* noop */ }
    const err = new Error(`写 ${fp}: ${e.message}`);
    err.internal = true;
    throw err;
  }
}
