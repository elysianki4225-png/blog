//! 内容加密：AES-256-GCM。
//!
//! 密钥模型（见 README「内容保险箱」一节）：
//! - 安装脚本首次启动时生成固定 32 字节密钥，写入 SECRET_FILE（默认 <data>/secret.key，0600）；
//! - 密钥不在任何 UI / API / 日志中出现，且没有轮换接口（按需求「固定且不可改」）；
//! - 数据库与 Telegram 里存的都是 `nonce || ciphertext`，不出现明文；
//! - 知道密钥文件的人（有 root 的部署者）可以解密——这是单机架构的物理上限，文档已声明。

use crate::error::AppError;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Key, Nonce,
};
use rand::RngCore;
use std::path::{Path, PathBuf};

const NONCE_LEN: usize = 12;
pub const KEY_LEN: usize = 32;

/// 加载密钥；文件缺失或长度不对时，生成一个新的并以 0600 写盘（首次启动 / 自愈）。
pub fn load_or_create_key(path: &Path) -> Result<[u8; KEY_LEN], AppError> {
    if let Ok(bytes) = std::fs::read(path) {
        if bytes.len() == KEY_LEN {
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(&bytes);
            return Ok(key);
        }
        tracing::warn!("密钥文件 {} 长度异常（{} 字节），将重新生成；旧密文将无法解密", path.display(), bytes.len());
    }
    let mut key = [0u8; KEY_LEN];
    rand::rngs::OsRng.fill_bytes(&mut key);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| AppError::internal(format!("create secret dir: {e}")))?;
    }
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).truncate(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(path).map_err(|e| AppError::internal(format!("write secret key: {e}")))?;
        f.write_all(&key).map_err(|e| AppError::internal(format!("write secret key: {e}")))?;
    }
    tracing::info!("已生成固定加密密钥 {}（0600，不再更换）", path.display());
    Ok(key)
}

/// 由加密密钥派生子密钥（域分离）：SHA-256(key || domain)。
pub fn derive_key(master: &[u8; KEY_LEN], domain: &[u8]) -> [u8; KEY_LEN] {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(master);
    hasher.update(b"::");
    hasher.update(domain);
    let digest = hasher.finalize();
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&digest);
    out
}

/// 默认密钥文件路径：优先 SECRET_FILE，否则 <upload_dir>/../secret.key。
pub fn default_secret_path(upload_dir: &str) -> PathBuf {
    if let Ok(v) = std::env::var("SECRET_FILE") {
        let v = v.trim().to_string();
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    PathBuf::from(upload_dir)
        .parent()
        .map(|p| p.join("secret.key"))
        .unwrap_or_else(|| PathBuf::from("secret.key"))
}

/// 加密：输出 nonce(12B) || ciphertext。
pub fn encrypt(key: &[u8; KEY_LEN], plaintext: &[u8]) -> Result<Vec<u8>, AppError> {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| AppError::internal(format!("encrypt: {e}")))?;
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// 解密：输入 nonce(12B) || ciphertext。
pub fn decrypt(key: &[u8; KEY_LEN], data: &[u8]) -> Result<Vec<u8>, AppError> {
    if data.len() < NONCE_LEN + 16 {
        return Err(AppError::internal("ciphertext too short"));
    }
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let nonce = Nonce::from_slice(&data[..NONCE_LEN]);
    cipher
        .decrypt(nonce, &data[NONCE_LEN..])
        .map_err(|e| AppError::internal(format!("decrypt: {e}")))
}

/// 字符串便捷封装（UTF-8）。
pub fn encrypt_str(key: &[u8; KEY_LEN], text: &str) -> Result<Vec<u8>, AppError> {
    encrypt(key, text.as_bytes())
}

pub fn decrypt_str(key: &[u8; KEY_LEN], data: &[u8]) -> Result<String, AppError> {
    let pt = decrypt(key, data)?;
    String::from_utf8(pt).map_err(|e| AppError::internal(format!("ciphertext not utf-8: {e}")))
}

/// 内容寻址：SHA-256 hex。
pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}
