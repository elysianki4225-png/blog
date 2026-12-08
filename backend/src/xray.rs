//! Xray 一键安装（管理员面板显式点击触发；**绝不自动安装**）。
//!
//! 场景：VPS 位于中国大陆、直连 `api.telegram.org` 失败时，给 Telegram 通信加一层
//! 加密代理以对抗主动探测封锁。真正的「出口」必须在境外 —— 因此本机 Xray 以
//! 127.0.0.1 SOCKS 入站 + 你提供的境外节点（vless/vmess URI）为出站。
//!
//! 实现方式与域名助手一致：后端写请求文件 → `sudo -n blog-xray-apply …`（root 助手）
//! → 助手下载/校验/安装 Xray 并拉起 `xray.service` → 结果 JSON 回传。
//!
//! 环境变量（便于测试/复刻部署）：`XRAY_HELPER` 覆盖助手路径。

use crate::error::AppError;
use serde_json::{json, Value};

/// 助手路径（root 权限，由 install.sh 安装 + sudoers 白名单）。
pub fn helper_path() -> String {
    std::env::var("XRAY_HELPER").unwrap_or_else(|_| "/usr/local/bin/blog-xray-apply".into())
}

pub fn state_dir(cfg: &crate::config::Config) -> std::path::PathBuf {
    std::path::PathBuf::from(&cfg.upload_dir)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| std::path::PathBuf::from("/var/lib/blog"))
}

pub fn result_path(cfg: &crate::config::Config) -> std::path::PathBuf {
    state_dir(cfg).join("xray-result.json")
}

pub fn read_result(cfg: &crate::config::Config) -> Option<Value> {
    let text = std::fs::read_to_string(result_path(cfg)).ok()?;
    serde_json::from_str(&text).ok()
}

/// 解析分享 URI（vless:// 或 vmess://）并构造 Xray outbound。
/// 失败返回 BadRequest（消息面向用户，中文）。
pub fn parse_upstream(raw: &str) -> Result<(Value, String), AppError> {
    let uri = raw.trim();
    if uri.starts_with("vless://") {
        parse_vless(uri)
    } else if uri.starts_with("vmess://") {
        parse_vmess(uri)
    } else {
        Err(AppError::BadRequest("只支持 vless:// 或 vmess:// 分享链接（你通常在「客户端 → 复制分享链接」拿到）".into()))
    }
}

fn valid_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &c) in b.iter().enumerate() {
        match i {
            8 | 13 | 18 | 23 => {
                if c != b'-' {
                    return false;
                }
            }
            _ => {
                if !c.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

fn param<'a>(query: &'a [(String, String)], key: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

fn parse_url_loose(uri: &str) -> Result<(String, String, u16, Vec<(String, String)>, String), AppError> {
    let parsed = url::Url::parse(uri)
        .map_err(|_| AppError::BadRequest("分享链接无法解析——请完整复制节点的分享链接".into()))?;
    let uuid = parsed.username().to_string();
    let host = parsed
        .host_str()
        .map(|h| h.to_string())
        .filter(|h| !h.is_empty())
        .ok_or_else(|| AppError::BadRequest("分享链接缺少服务器地址".into()))?;
    let port = parsed
        .port()
        .ok_or_else(|| AppError::BadRequest("分享链接缺少端口（例如 :443）".into()))?;
    let query: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let remark = parsed.fragment().unwrap_or("").to_string();
    Ok((uuid, host, port, query, remark))
}

fn parse_vless(uri: &str) -> Result<(Value, String), AppError> {
    let (uuid, host, port, query, remark) = parse_url_loose(uri)?;
    if !valid_uuid(&uuid) {
        return Err(AppError::BadRequest("vless 链接里的 UUID 不合法".into()));
    }

    let network = param(&query, "type").unwrap_or("tcp").to_ascii_lowercase();
    let security = param(&query, "security").unwrap_or("none").to_ascii_lowercase();
    let sni = param(&query, "sni").or_else(|| param(&query, "host")).unwrap_or(&host).to_string();
    let fp = param(&query, "fp").unwrap_or("chrome").to_string();
    let flow = param(&query, "flow").unwrap_or("").to_string();

    let mut stream = json!({
        "network": match network.as_str() {
            "ws" => "ws",
            "grpc" => "grpc",
            "tcp" => "tcp",
            "kcp" => "kcp",
            "h2" | "http" => "http",
            other => return Err(AppError::BadRequest(format!("暂不支持的传输层：{other}（支持 tcp/ws/grpc/kcp/h2）"))),
        },
        "security": security,
    });

    match security.as_str() {
        "tls" => {
            let mut tls = json!({ "serverName": sni });
            if let Some(fpv) = param(&query, "fp") {
                tls["fingerprint"] = json!(fpv);
            }
            if param(&query, "allowInsecure") == Some("1") {
                tls["allowInsecure"] = json!(true);
            }
            stream["tlsSettings"] = tls;
        }
        "reality" => {
            let pbk = param(&query, "pbk")
                .filter(|v| !v.is_empty())
                .ok_or_else(|| AppError::BadRequest("Reality 节点缺少 pbk（公钥）——分享链接必须完整复制".into()))?;
            stream["realitySettings"] = json!({
                "serverName": sni,
                "fingerprint": fp,
                "publicKey": pbk,
                "shortId": param(&query, "sid").unwrap_or(""),
                "spiderX": param(&query, "spx").unwrap_or(""),
            });
        }
        "none" | "" => {}
        other => {
            return Err(AppError::BadRequest(format!("暂不支持的 security：{other}（支持 none/tls/reality）")));
        }
    }

    match network.as_str() {
        "ws" | "h2" | "http" => {
            stream["wsSettings"] = json!({
                "path": param(&query, "path").filter(|p| !p.is_empty()).unwrap_or(if network == "ws" { "/" } else { "/" }),
                "host": param(&query, "host").unwrap_or(&host),
            });
        }
        "grpc" => {
            stream["grpcSettings"] = json!({
                "serviceName": param(&query, "serviceName").or_else(|| param(&query, "path")).unwrap_or(""),
            });
        }
        _ => {}
    }

    let mut user = json!({ "id": uuid, "encryption": "none" });
    if !flow.is_empty() {
        user["flow"] = json!(flow);
    }

    let outbound = json!({
        "tag": "blog-proxy",
        "protocol": "vless",
        "settings": {
            "vnext": [{ "address": host, "port": port, "users": [user] }],
        },
        "streamSettings": stream,
    });
    let label = if remark.is_empty() { format!("vless://{host}:{port}") } else { remark };
    Ok((outbound, label))
}

fn parse_vmess(uri: &str) -> Result<(Value, String), AppError> {
    use base64::{engine::general_purpose, Engine as _};
    let payload = uri["vmess://".len()..].split('#').next().unwrap_or("").trim();
    let decoded = general_purpose::STANDARD
        .decode(payload)
        .or_else(|_| general_purpose::URL_SAFE.decode(payload))
        .or_else(|_| general_purpose::STANDARD_NO_PAD.decode(payload))
        .or_else(|_| general_purpose::URL_SAFE_NO_PAD.decode(payload))
        .map_err(|_| AppError::BadRequest("vmess 链接内容不是合法的 base64 —— 请完整复制分享链接".into()))?;
    let v: Value = serde_json::from_slice(&decoded)
        .map_err(|_| AppError::BadRequest("vmess 链接内容不是合法的 JSON".into()))?;

    let host = v.get("add").and_then(Value::as_str).unwrap_or("").to_string();
    if host.is_empty() {
        return Err(AppError::BadRequest("vmess 链接缺少服务器地址 add".into()));
    }
    let port: u16 = v
        .get("port")
        .and_then(|p| p.as_u64().or_else(|| p.as_str().and_then(|s| s.parse().ok())))
        .and_then(|p| u16::try_from(p).ok())
        .ok_or_else(|| AppError::BadRequest("vmess 链接缺少端口 port".into()))?;
    let uuid = v.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    if !valid_uuid(&uuid) {
        return Err(AppError::BadRequest("vmess 链接里的 UUID 不合法".into()));
    }
    let network = v.get("net").and_then(Value::as_str).unwrap_or("tcp").to_ascii_lowercase();
    let tls = v.get("tls").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    let sni = v.get("sni").or_else(|| v.get("host")).and_then(Value::as_str).unwrap_or(&host).to_string();
    let path_raw = v.get("path").and_then(Value::as_str).unwrap_or("/").to_string();
    let path = if path_raw.is_empty() { "/".to_string() } else { path_raw };
    let header_host = v.get("host").and_then(Value::as_str).unwrap_or(&host).to_string();
    let remark = v.get("ps").and_then(Value::as_str).unwrap_or("").to_string();

    let mut stream = json!({
        "network": match network.as_str() {
            "ws" => "ws",
            "grpc" => "grpc",
            "tcp" | "" => "tcp",
            "kcp" => "kcp",
            "h2" | "http" => "http",
            other => return Err(AppError::BadRequest(format!("暂不支持的传输层：{other}（支持 tcp/ws/grpc/kcp/h2）"))),
        },
        "security": if tls == "tls" { "tls" } else { "none" },
    });
    match stream["network"].as_str().unwrap_or("tcp") {
        "ws" | "http" => {
            stream["wsSettings"] = json!({ "path": path, "host": header_host });
        }
        "grpc" => {
            stream["grpcSettings"] = json!({ "serviceName": path });
        }
        _ => {}
    }
    if tls == "tls" {
        let mut tls_obj = json!({ "serverName": sni });
        if let Some(fp) = v.get("fp").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            tls_obj["fingerprint"] = json!(fp);
        }
        if v.get("allowInsecure").and_then(Value::as_str) == Some("1") {
            tls_obj["allowInsecure"] = json!(true);
        }
        stream["tlsSettings"] = tls_obj;
    }

    let outbound = json!({
        "tag": "blog-proxy",
        "protocol": "vmess",
        "settings": {
            "vnext": [{
                "address": host,
                "port": port,
                "users": [{ "id": uuid, "alterId": 0, "security": "auto" }],
            }],
        },
        "streamSettings": stream,
    });
    let label = if remark.is_empty() { format!("vmess://{host}:{port}") } else { remark };
    Ok((outbound, label))
}

/// 完整 Xray 配置：本地回环 SOCKS（无认证）→ 节点 outbound。
pub fn build_config(outbound: &Value, socks_port: u16) -> Value {
    json!({
        "log": { "loglevel": "warning" },
        "inbounds": [{
            "tag": "blog-socks",
            "listen": "127.0.0.1",
            "port": socks_port,
            "protocol": "socks",
            "settings": { "auth": "noauth", "udp": false },
        }],
        "outbounds": [outbound, { "protocol": "freedom", "tag": "direct" }],
    })
}

/// 选一个当前空闲的回环端口（22000–32000 随机），绑定-释放（竞态无妨：助手还会复核）。
pub fn pick_free_port() -> Result<u16, AppError> {
    use std::net::TcpListener;
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(42);
    for _ in 0..40 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let port = 22000 + (seed % 10000) as u16;
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return Ok(port);
        }
    }
    Err(AppError::Internal("无法找到空闲端口（22000–32000），请稍后重试".into()))
}

/// 写请求并调用 root 助手；返回助手结果 JSON。
pub async fn run_helper(
    cfg: &std::sync::Arc<crate::config::Config>,
    payload: Value,
    timeout_secs: u64,
) -> Result<Value, AppError> {
    let state_dir = state_dir(cfg);
    std::fs::create_dir_all(&state_dir).map_err(AppError::internal)?;
    let request_path = state_dir.join("xray-request.json");
    let pretty = serde_json::to_string_pretty(&payload).map_err(AppError::internal)?;
    crate::modules::domain::write_private(&request_path, &pretty, 0o600)
        .map_err(|e| AppError::Internal(e.to_string()))?;

    let helper = helper_path();
    if !std::path::Path::new(&helper).exists() {
        return Err(AppError::Internal(format!(
            "未安装 Xray 助手 {helper}（请重新运行 deploy/install.sh 后再试）"
        )));
    }
    let child = tokio::process::Command::new("sudo")
        .arg("-n")
        .arg(&helper)
        .arg(&request_path)
        .output();
    let output = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), child)
        .await
        .map_err(|_| AppError::Internal(format!("Xray 助手超时（{timeout_secs}s），请查看 journalctl -u xray 与 /var/lib/blog/xray-result.json")))?
        .map_err(|e| AppError::Internal(format!("无法调用 sudo {helper}：{e}")))?;

    match read_result(cfg) {
        Some(r) => Ok(r),
        None => {
            let stderr: String = String::from_utf8_lossy(&output.stderr).chars().take(600).collect();
            Err(AppError::Internal(format!(
                "Xray 助手没有写出结果（退出码 {}）：{}",
                output.status.code().map(|c| c.to_string()).unwrap_or_else(|| "?".into()),
                stderr
            )))
        }
    }
}
