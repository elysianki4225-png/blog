-- v0.4 — 通行密钥 / 安全密钥（WebAuthn / FIDO2）
-- 管理员可以在「设置 → 安全密钥」里注册自己的手机 / 电脑 / 硬件密钥（如 YubiKey），
-- 之后在登录页用「安全密钥登录」直接进入后台（公钥认证，替代密码）。
-- 仅保存公钥等验证所需的数据（认证器私钥永远不出设备）。
CREATE TABLE IF NOT EXISTS webauthn_credentials (
    credential_id TEXT PRIMARY KEY,             -- base64url 的 credential id（原始字节）
    label         TEXT NOT NULL DEFAULT '安全密钥',
    passkey       TEXT NOT NULL,                -- Passkey 的 JSON 序列化（公钥 + 计数器等）
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webauthn_credentials_created ON webauthn_credentials (created_at);
