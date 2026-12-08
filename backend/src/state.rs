//! 请求间共享的应用状态。

use crate::config::Config;
use sqlx::SqlitePool;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use webauthn_rs::prelude::Webauthn;

#[derive(Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub cfg: Arc<Config>,
    /// 登录失败限流（全局简易固定窗口：5 分钟最多 30 次失败尝试）。
    /// 单实例进程，用 std::sync::Mutex 足够。
    pub login_limiter: Arc<Mutex<LoginLimiter>>,
    /// 内容加密主密钥（AES-256-GCM，派生 post/media 子密钥）。仅内存驻留。
    pub content_key: [u8; crate::crypto::KEY_LEN],
    /// WebAuthn 实例（由 PUBLIC_BASE_URL 的域名构造）；未启用时为 None。
    pub webauthn: Option<Arc<Webauthn>>,
    /// 未完成的 WebAuthn 挑战（内存、一次性、5 分钟过期）。
    pub passkeys: Arc<Mutex<crate::modules::admin::passkey::ChallengeStore>>,
}

#[derive(Default)]
pub struct LoginLimiter {
    failures: Vec<Instant>,
}

impl LoginLimiter {
    const WINDOW: std::time::Duration = std::time::Duration::from_secs(300);
    const MAX_FAILURES: usize = 30;

    /// 记录一次失败，返回当前窗口内的失败次数。
    pub fn record_failure(&mut self) -> usize {
        self.prune();
        self.failures.push(Instant::now());
        self.failures.len()
    }

    /// 当前是否已被限流。
    pub fn is_limited(&self) -> bool {
        let cutoff = Instant::now() - Self::WINDOW;
        self.failures.iter().filter(|t| **t > cutoff).count() >= Self::MAX_FAILURES
    }

    pub fn reset(&mut self) {
        self.failures.clear();
    }

    fn prune(&mut self) {
        let cutoff = Instant::now() - Self::WINDOW;
        self.failures.retain(|t| *t > cutoff);
    }
}
