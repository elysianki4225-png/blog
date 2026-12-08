// 内容加密：AES-256-GCM + Argon2id 密码哈希（与 Go/Rust 字节级兼容）。
//   - 主密钥：32B 固定文件（0600），缺失/长度异常时重新生成
//   - 子密钥：SHA-256(master || "::" || domain)
//   - 密文：nonce(12B) || ciphertext || tag(16B)（GCM 标准封装）
//   - 密码：Argon2id PHC（v=19, m=19456, t=2, p=1, salt 16B, 输出 32B）
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { argon2id } from 'hash-wasm';

const KEY_LEN = 32;
const NONCE_LEN = 12;
const SALT_LEN = 16;
const PHC_VERSION = 19;
const DEF_MEMORY_KIB = 19 * 1024;
const DEF_TIME = 2;
const DEF_THREADS = 1;

// loadOrCreateKey 加载主密钥；缺失或长度不对时生成并 0600 写盘。
export function loadOrCreateKey(filePath) {
  try {
    const data = fs.readFileSync(filePath);
    if (data.length === KEY_LEN) return data;
    // 长度异常：重新生成（旧密文将无法解密）
  } catch {
    // 缺失 → 生成
  }
  const key = randomBytes(KEY_LEN);
  const dir = path.dirname(filePath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(filePath, key, { mode: 0o600 });
  return key;
}

// deriveKey 域分离派生：SHA-256(key || "::" || domain)。
export function deriveKey(master, domain) {
  const h = createHash('sha256');
  h.update(master);
  h.update('::');
  h.update(domain);
  return h.digest();
}

export function postKey(master) {
  return deriveKey(master, 'blog-post-v1');
}

export function mediaKey(master) {
  return deriveKey(master, 'blog-media-v1');
}

// encrypt → nonce(12B) || ciphertext || tag(16B)。
export function encrypt(key, plaintext) {
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]);
}

// decrypt 输入 nonce(12B) || ciphertext || tag(16B)。
export function decrypt(key, data) {
  if (data.length < NONCE_LEN + 16) throw new Error('ciphertext too short');
  const nonce = data.subarray(0, NONCE_LEN);
  const tag = data.subarray(data.length - 16);
  const ct = data.subarray(NONCE_LEN, data.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

export function encryptStr(key, text) {
  return encrypt(key, Buffer.from(text, 'utf8'));
}

export function decryptStr(key, data) {
  return decrypt(key, data).toString('utf8');
}

export function sha256hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function b64StdUnpadded(buf) {
  return buf.toString('base64').replace(/=+$/, '');
}

// hashPassword Argon2id → PHC 串（参数与 Rust argon2 默认一致）。
export async function hashPassword(password) {
  const salt = randomBytes(SALT_LEN);
  const hash = await argon2id({
    password: Buffer.from(password, 'utf8'),
    salt,
    parallelism: DEF_THREADS,
    iterations: DEF_TIME,
    memorySize: DEF_MEMORY_KIB,
    hashLength: KEY_LEN,
    outputType: 'binary',
  });
  return `$argon2id$v=${PHC_VERSION}$m=${DEF_MEMORY_KIB},t=${DEF_TIME},p=${DEF_THREADS}$${b64StdUnpadded(salt)}$${b64StdUnpadded(Buffer.from(hash))}`;
}

// verifyPassword 校验 PHC 串（m/t/p 从串解析 —— 与 Go/Rust 互认）。
export async function verifyPassword(password, encoded) {
  const parts = String(encoded).split('$');
  if (parts.length !== 6 || parts[1] !== 'argon2id' || parts[2] !== `v=${PHC_VERSION}`) return false;
  let m = 0, t = 0, p = 0;
  for (const kv of parts[3].split(',')) {
    const i = kv.indexOf('=');
    if (i < 0) return false;
    const n = Number(kv.slice(i + 1));
    if (!Number.isFinite(n) || n < 0) return false;
    if (kv.slice(0, i) === 'm') m = n;
    else if (kv.slice(0, i) === 't') t = n;
    else if (kv.slice(0, i) === 'p') p = n;
  }
  if (!m || !t || !p) return false;
  let salt, want;
  try {
    salt = Buffer.from(parts[4], 'base64');
    want = Buffer.from(parts[5], 'base64');
  } catch {
    return false;
  }
  if (want.length === 0) return false;
  const got = Buffer.from(await argon2id({
    password: Buffer.from(password, 'utf8'),
    salt,
    parallelism: p,
    iterations: t,
    memorySize: m,
    hashLength: want.length,
    outputType: 'binary',
  }));
  return got.length === want.length && timingSafeEqual(got, want);
}
