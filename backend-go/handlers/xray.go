package handlers

// Xray 一键安装（管理员面板显式点击触发；绝不自动安装）。
//
// 场景：VPS 位于中国大陆、直连 api.telegram.org 失败时，给 Telegram 通信加一层
// 加密代理。本机 Xray 以 127.0.0.1 SOCKS 入站 + 你提供的境外节点（vless/vmess URI）为出站。
// 实现方式与域名助手一致：后端写请求文件 → sudo -n blog-xray-apply … → 结果 JSON 回传。
// 环境变量：XRAY_HELPER 覆盖助手路径。对应 Rust xray.rs + modules/xray.rs。

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// pickFreePort 选一个当前空闲的回环端口（22000–32000 随机；竞态无妨：助手还会复核）。
func pickFreePort() (uint16, error) {
	rnd := time.Now().UnixNano()
	for i := 0; i < 40; i++ {
		rnd = rnd*6364136223846793005 + 1442695040888963407
		seed := uint64(rnd)
		port := uint16(22000 + seed%10000)
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			ln.Close()
			return port, nil
		}
	}
	return 0, internalErr("无法找到空闲端口（22000–32000），请稍后重试")
}

func validUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
	}
	return true
}

// queryParams 大小写不敏感取参（与 Rust param() 一致）。
func queryParams(q url.Values, key string) (string, bool) {
	for k, vs := range q {
		if strings.EqualFold(k, key) && len(vs) > 0 {
			return vs[0], true
		}
	}
	return "", false
}

func paramOr(q url.Values, key, def string) string {
	if v, ok := queryParams(q, key); ok {
		return v
	}
	return def
}

// parseUpstream 解析分享URI（vless:// 或 vmess://）并构造 Xray outbound。
// 返回 (outbound, label, upstreamHost)。失败为面向用户的 400 文案（与 Rust 一致）。
func parseUpstream(raw string) (map[string]any, string, string, error) {
	uri := strings.TrimSpace(raw)
	switch {
	case strings.HasPrefix(uri, "vless://"):
		return parseVless(uri)
	case strings.HasPrefix(uri, "vmess://"):
		return parseVmess(uri)
	default:
		return nil, "", "", badReq("只支持 vless:// 或 vmess:// 分享链接（你通常在「客户端 → 复制分享链接」拿到）")
	}
}

func parseVless(uri string) (map[string]any, string, string, error) {
	parsed, err := url.Parse(uri)
	if err != nil {
		return nil, "", "", badReq("分享链接无法解析——请完整复制节点的分享链接")
	}
	uuid := ""
	if parsed.User != nil {
		uuid = parsed.User.Username()
	}
	host := parsed.Hostname()
	if host == "" {
		return nil, "", "", badReq("分享链接缺少服务器地址")
	}
	portStr := parsed.Port()
	if portStr == "" {
		return nil, "", "", badReq("分享链接缺少端口（例如 :443）")
	}
	port64, err := strconv.ParseInt(portStr, 10, 32)
	if err != nil || port64 < 0 || port64 > 65535 {
		return nil, "", "", badReq("分享链接缺少端口（例如 :443）")
	}
	port := int(port64)
	q := parsed.Query()
	remark := parsed.Fragment

	if !validUUID(uuid) {
		return nil, "", "", badReq("vless 链接里的 UUID 不合法")
	}

	network := strings.ToLower(paramOr(q, "type", "tcp"))
	security := strings.ToLower(paramOr(q, "security", "none"))
	sni := paramOr(q, "sni", "")
	if sni == "" {
		sni = paramOr(q, "host", host)
	}
	if sni == "" {
		sni = host
	}
	fp := paramOr(q, "fp", "chrome")
	flow := paramOr(q, "flow", "")

	switch network {
	case "ws", "grpc", "tcp", "kcp", "h2", "http":
	default:
		return nil, "", "", badReq(fmt.Sprintf("暂不支持的传输层：%s（支持 tcp/ws/grpc/kcp/h2）", network))
	}
	stream := map[string]any{"network": network, "security": security}

	switch security {
	case "tls":
		tlsObj := map[string]any{"serverName": sni}
		if v, ok := queryParams(q, "fp"); ok {
			tlsObj["fingerprint"] = v
		}
		if paramOr(q, "allowInsecure", "") == "1" {
			tlsObj["allowInsecure"] = true
		}
		stream["tlsSettings"] = tlsObj
	case "reality":
		pbk, ok := queryParams(q, "pbk")
		if !ok || pbk == "" {
			return nil, "", "", badReq("Reality 节点缺少 pbk（公钥）——分享链接必须完整复制")
		}
		stream["realitySettings"] = map[string]any{
			"serverName":  sni,
			"fingerprint": fp,
			"publicKey":   pbk,
			"shortId":     paramOr(q, "sid", ""),
			"spiderX":     paramOr(q, "spx", ""),
		}
	case "none", "":
	default:
		return nil, "", "", badReq(fmt.Sprintf("暂不支持的 security：%s（支持 none/tls/reality）", security))
	}

	switch network {
	case "ws", "h2", "http":
		path := paramOr(q, "path", "/")
		if path == "" {
			path = "/"
		}
		hostHdr := paramOr(q, "host", host)
		stream["wsSettings"] = map[string]any{"path": path, "host": hostHdr}
	case "grpc":
		service := paramOr(q, "serviceName", "")
		if service == "" {
			service = paramOr(q, "path", "")
		}
		stream["grpcSettings"] = map[string]any{"serviceName": service}
	}

	user := map[string]any{"id": uuid, "encryption": "none"}
	if flow != "" {
		user["flow"] = flow
	}
	outbound := map[string]any{
		"tag":      "blog-proxy",
		"protocol": "vless",
		"settings": map[string]any{
			"vnext": []any{map[string]any{
				"address": host,
				"port":    port,
				"users":   []any{user},
			}},
		},
		"streamSettings": stream,
	}
	label := fmt.Sprintf("vless://%s:%d", host, port)
	if remark != "" {
		label = remark
	}
	return outbound, label, host, nil
}

func parseVmess(uri string) (map[string]any, string, string, error) {
	payload := uri[len("vmess://"):]
	if idx := strings.Index(payload, "#"); idx >= 0 {
		payload = payload[:idx]
	}
	payload = strings.TrimSpace(payload)
	decoded, err := decodeBase64Any(payload)
	if err != nil {
		return nil, "", "", badReq("vmess 链接内容不是合法的 base64 —— 请完整复制分享链接")
	}
	var v map[string]any
	if err := json.Unmarshal(decoded, &v); err != nil {
		return nil, "", "", badReq("vmess 链接内容不是合法的 JSON")
	}
	strOf := func(key string) string {
		if s, ok := v[key].(string); ok {
			return s
		}
		return ""
	}
	host := strOf("add")
	if host == "" {
		return nil, "", "", badReq("vmess 链接缺少服务器地址 add")
	}
	port := -1
	switch p := v["port"].(type) {
	case float64:
		if p >= 0 && p <= 65535 && p == float64(int(p)) {
			port = int(p)
		}
	case string:
		if n, err := strconv.Atoi(p); err == nil && n >= 0 && n <= 65535 {
			port = n
		}
	}
	if port < 0 {
		return nil, "", "", badReq("vmess 链接缺少端口 port")
	}
	uuid := strOf("id")
	if !validUUID(uuid) {
		return nil, "", "", badReq("vmess 链接里的 UUID 不合法")
	}
	network := strings.ToLower(strOf("net"))
	tls := strings.ToLower(strOf("tls"))
	sni := strOf("sni")
	if sni == "" {
		sni = strOf("host")
	}
	if sni == "" {
		sni = host
	}
	pathRaw := strOf("path")
	if pathRaw == "" {
		pathRaw = "/"
	}
	path := pathRaw
	headerHost := strOf("host")
	remark := strOf("ps")

	switch network {
	case "ws", "grpc", "tcp", "", "kcp", "h2", "http":
	default:
		return nil, "", "", badReq(fmt.Sprintf("暂不支持的传输层：%s（支持 tcp/ws/grpc/kcp/h2）", network))
	}
	sec := "none"
	if tls == "tls" {
		sec = "tls"
	}
	stream := map[string]any{"network": network, "security": sec}
	switch network {
	case "ws", "http":
		stream["wsSettings"] = map[string]any{"path": path, "host": headerHost}
	case "grpc":
		stream["grpcSettings"] = map[string]any{"serviceName": path}
	}
	if tls == "tls" {
		tlsObj := map[string]any{"serverName": sni}
		if fp := strOf("fp"); fp != "" {
			tlsObj["fingerprint"] = fp
		}
		if strOf("allowInsecure") == "1" {
			tlsObj["allowInsecure"] = true
		}
		stream["tlsSettings"] = tlsObj
	}

	outbound := map[string]any{
		"tag":      "blog-proxy",
		"protocol": "vmess",
		"settings": map[string]any{
			"vnext": []any{map[string]any{
				"address": host,
				"port":    port,
				"users":   []any{map[string]any{"id": uuid, "alterId": 0, "security": "auto"}},
			}},
		},
		"streamSettings": stream,
	}
	label := fmt.Sprintf("vmess://%s:%d", host, port)
	if remark != "" {
		label = remark
	}
	return outbound, label, host, nil
}

// decodeBase64Any 依次尝试 standard/url-safe（带与不带 padding）。
func decodeBase64Any(s string) ([]byte, error) {
	encodings := []*base64.Encoding{
		base64.StdEncoding, base64.URLEncoding,
		base64.RawStdEncoding, base64.RawURLEncoding,
	}
	for _, enc := range encodings {
		if b, err := enc.DecodeString(s); err == nil {
			return b, nil
		}
	}
	return nil, fmt.Errorf("invalid base64")
}

// buildXrayConfig 完整 Xray 配置：本地回环 SOCKS（无认证）→ 节点 outbound。
func buildXrayConfig(outbound map[string]any, socksPort uint16) map[string]any {
	return map[string]any{
		"log": map[string]any{"loglevel": "warning"},
		"inbounds": []any{map[string]any{
			"tag":      "blog-socks",
			"listen":   "127.0.0.1",
			"port":     socksPort,
			"protocol": "socks",
			"settings": map[string]any{"auth": "noauth", "udp": false},
		}},
		"outbounds": []any{outbound, map[string]any{"protocol": "freedom", "tag": "direct"}},
	}
}

// runXrayHelper 写请求并调用 root 助手；返回助手结果 JSON。
func (a *AdminHandlers) runXrayHelper(payload map[string]any, timeoutSecs int64) (map[string]any, error) {
	stateDir := xrayStateDirFor(a.Cfg.UploadDir)
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, internalf("写 %s: %v", stateDir, err)
	}
	requestPath := filepath.Join(stateDir, "xray-request.json")
	pretty, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return nil, internalErr(err.Error())
	}
	if err := writePrivate(requestPath, pretty, 0o600); err != nil {
		return nil, internalErr(err.Error())
	}
	// 清掉上次结果，避免读到陈旧文件
	resultPath := filepath.Join(stateDir, "xray-result.json")
	_ = os.Remove(resultPath)

	helper := xrayHelperPath()
	if !fileExists(helper) {
		return nil, internalErr(fmt.Sprintf("未安装 Xray 助手 %s（请重新运行 deploy/install.sh 后再试）", helper))
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSecs)*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sudo", "-n", helper, requestPath)
	stderr := &strings.Builder{}
	cmd.Stderr = stderr
	cmd.Stdout = nil
	runErr := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		return nil, internalErr(fmt.Sprintf("Xray 助手超时（%ds），请查看 journalctl -u xray 与 %s", timeoutSecs, resultPath))
	}
	if runErr != nil && !fileExists(resultPath) {
		if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			// 退出但没写结果 → 走下方统一报错
		} else {
			return nil, internalErr(fmt.Sprintf("无法调用 sudo %s：%v", helper, runErr))
		}
	}
	data, err := os.ReadFile(resultPath)
	if err != nil {
		code := "?"
		if cmd.ProcessState != nil {
			code = strconv.Itoa(cmd.ProcessState.ExitCode())
		}
		msg := stderr.String()
		runes := []rune(msg)
		if len(runes) > 600 {
			msg = string(runes[:600])
		}
		return nil, internalErr(fmt.Sprintf("Xray 助手没有写出结果（退出码 %s）：%s", code, msg))
	}
	var result map[string]any
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, internalErr(fmt.Sprintf("Xray 助手结果不是合法 JSON：%v", err))
	}
	return result, nil
}

// XrayInstall POST /api/admin/xray/install
func (a *AdminHandlers) XrayInstall(w http.ResponseWriter, r *http.Request) {
	var input struct {
		UpstreamURI        string `json:"upstreamUri"`
		DisclaimerAccepted bool   `json:"disclaimerAccepted"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if !input.DisclaimerAccepted {
		writeErr(w, http.StatusBadRequest, "请先阅读并勾选法律免责声明")
		return
	}
	uri := strings.TrimSpace(input.UpstreamURI)
	if uri == "" {
		writeErr(w, http.StatusBadRequest, "请粘贴境外节点的 vless:// 或 vmess:// 分享链接")
		return
	}
	if len([]rune(uri)) > 2048 {
		writeErr(w, http.StatusBadRequest, "分享链接过长")
		return
	}
	outbound, label, upstreamHost, err := parseUpstream(uri)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	port, err := pickFreePort()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	xConfig := buildXrayConfig(outbound, port)

	stateDir := xrayStateDirFor(a.Cfg.UploadDir)
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		serverErr(w, err)
		return
	}
	staged := filepath.Join(stateDir, "xray-staged-config.json")
	pretty, err := json.MarshalIndent(xConfig, "", "  ")
	if err != nil {
		serverErr(w, err)
		return
	}
	if err := writePrivate(staged, pretty, 0o600); err != nil {
		serverErr(w, err)
		return
	}
	payload := map[string]any{
		"action":        "install",
		"staged_config": staged,
		"socks_port":    port,
	}
	result, err := a.runXrayHelper(payload, 300)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	ok, _ := result["ok"].(bool)
	if !ok {
		errMsg, _ := result["error"].(string)
		if errMsg == "" {
			errMsg = "未知错误"
		}
		logMsg, _ := result["log"].(string)
		if logMsg == "" {
			serverErr(w, internalErr(fmt.Sprintf("Xray 安装失败：%s", errMsg)))
			return
		}
		serverErr(w, internalErr(fmt.Sprintf("Xray 安装失败：%s（%s）", errMsg, logMsg)))
		return
	}
	version, _ := result["version"].(string)
	urlStr := fmt.Sprintf("socks5://127.0.0.1:%d", port)
	if err := a.saveProxy(TgProxy{
		Mode: "xray",
		URL:  &urlStr,
		Xray: &XrayInfo{
			UpstreamHost: upstreamHost,
			Port:         port,
			Version:      version,
			InstalledAt:  sqliteLocalNow(),
		},
	}); err != nil {
		dbErr(w, err)
		return
	}
	via, err := a.probeViaProxy()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"label":    label,
		"proxy":    a.loadProxy(),
		"proxy_ok": via,
	})
}

// XrayUninstall POST /api/admin/xray/uninstall
func (a *AdminHandlers) XrayUninstall(w http.ResponseWriter, r *http.Request) {
	payload := map[string]any{"action": "uninstall"}
	result, err := a.runXrayHelper(payload, 60)
	if err != nil {
		writeAppErr(w, err)
		return
	}
	ok, _ := result["ok"].(bool)
	if !ok {
		errMsg, _ := result["error"].(string)
		if errMsg == "" {
			errMsg = "未知错误"
		}
		serverErr(w, internalErr(fmt.Sprintf("Xray 卸载失败：%s", errMsg)))
		return
	}
	cur := a.loadProxy()
	if cur.Mode == "xray" {
		if err := a.saveProxy(directProxy()); err != nil {
			dbErr(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "proxy": a.loadProxy()})
}

// xrayStateDirFor 由 upload 目录推导状态目录。
func xrayStateDirFor(uploadDir string) string {
	parent := filepath.Dir(filepath.Clean(uploadDir))
	if parent == "" || parent == "." {
		return "/var/lib/blog"
	}
	return parent
}

// writePrivate 以指定权限原子写文件（对齐 Rust modules::domain::write_private）。
func writePrivate(path string, content []byte, mode os.FileMode) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, content, mode); err != nil {
		return fmt.Errorf("写 %s: %v", path, err)
	}
	if err := os.Chmod(tmp, mode); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("写 %s: %v", path, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("写 %s: %v", path, err)
	}
	return nil
}
