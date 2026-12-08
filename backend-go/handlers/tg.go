package handlers

// Telegram 访问代理 + Bot API 客户端（对应 Rust proxy.rs + storage.rs 的 tg_api 一族）。
//
// - 代理配置存 meta 键 `tg_proxy`（JSON）：{ mode: "none"|"socks5"|"http"|"xray", url?, xray? }
// - 作用于所有发往 Telegram 的请求（sendDocument / getFile / getMe / deleteMessage …）
// - 用户显式配置了代理但代理不可用时，TG 请求直接失败（不静默回落直连）
// - 坏 JSON 视为未配置（宽松）；显式 URL 校验失败在 PUT 时报错

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"blog-backend-go/settings"

	xproxy "golang.org/x/net/proxy"
)

// XrayInfo Xray 安装信息（存 tg_proxy.xray）。
type XrayInfo struct {
	UpstreamHost string `json:"upstream_host"`
	Port         uint16 `json:"port"`
	Version      string `json:"version"`
	InstalledAt  string `json:"installed_at"`
}

// TgProxy 代理配置（JSON 与 Rust serde 一致：url/xray 为 null 时省略）。
type TgProxy struct {
	Mode string    `json:"mode"`
	URL  *string   `json:"url,omitempty"`
	Xray *XrayInfo `json:"xray,omitempty"`
}

// directProxy 直连配置。
func directProxy() TgProxy { return TgProxy{Mode: "none"} }

// loadProxy 读取代理配置；meta 缺失/坏 JSON → 直连（宽松，避免坏配置拖垮站点）。
func (a *AdminHandlers) loadProxy() TgProxy {
	raw, ok := a.getMeta("tg_proxy")
	if !ok || raw == "" {
		return directProxy()
	}
	var p TgProxy
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		return directProxy()
	}
	return p
}

// saveProxy 写入代理配置（调用方需先校验 URL）。
func (a *AdminHandlers) saveProxy(p TgProxy) error {
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return a.setMeta("tg_proxy", string(raw))
}

// validateProxyURL 校验用户输入的代理 URL；返回规范化（trim 后）字符串。
// 与 Rust proxy::validate_proxy_url 错误文案逐字一致。
func validateProxyURL(mode, raw string) (string, error) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", badReq("代理地址不能为空")
	}
	if len([]rune(v)) > 300 {
		return "", badReq("代理地址过长（最多 300 字符）")
	}
	u, err := url.Parse(v)
	if err != nil || u.Scheme == "" {
		return "", badReq("代理地址无法解析（示例：socks5://127.0.0.1:1080 或 http://user:pass@127.0.0.1:8080）")
	}
	if u.Hostname() == "" {
		return "", badReq("代理地址缺少主机名")
	}
	switch mode {
	case "socks5":
		if u.Scheme != "socks5" && u.Scheme != "socks5h" {
			return "", badReq("SOCKS 模式只支持 socks5:// 或 socks5h://")
		}
	case "http":
		if u.Scheme != "http" && u.Scheme != "https" {
			return "", badReq("HTTP 模式只支持 http:// 或 https://")
		}
	default:
		return "", badReq("未知代理模式（socks5 | http | none）")
	}
	if u.Port() == "" {
		return "", badReq("代理地址需要显式端口号（例如 socks5://127.0.0.1:1080）")
	}
	return v, nil
}

// tgHTTPClient 构造走（可选）代理的 HTTP 客户端。
// 解析失败（理论上 PUT 已校验）→ internal 错误，文案与 Rust 一致。
func (a *AdminHandlers) tgHTTPClient(timeout time.Duration) (*http.Client, error) {
	p := a.loadProxy()
	transport := &http.Transport{}
	urlStr := ""
	label := ""
	switch p.Mode {
	case "socks5", "xray":
		if p.URL != nil {
			urlStr = *p.URL
		}
		if p.Mode == "socks5" {
			label = "SOCKS5"
		} else {
			label = "Xray（本地 SOCKS）"
		}
	case "http":
		if p.URL != nil {
			urlStr = *p.URL
		}
		label = "HTTP"
	default:
		// none / 未知模式 → 直连
		return &http.Client{Timeout: timeout, Transport: transport}, nil
	}
	if urlStr == "" {
		// 兼容：只有 xray 卸载残留的空壳 → 直连（与 Rust build_proxy 一致）
		return &http.Client{Timeout: timeout, Transport: transport}, nil
	}
	pu, err := url.Parse(urlStr)
	if err != nil {
		return nil, internalf("%s 代理地址无效（%v），请到「设置 → Telegram 代理」修正", label, err)
	}
	switch p.Mode {
	case "socks5", "xray":
		// x/net/proxy 只认 socks5://（把域名交给代理解析，即 socks5h 语义）
		if pu.Scheme == "socks5h" {
			pu.Scheme = "socks5"
		}
		dialer, err := xproxy.FromURL(pu, xproxy.Direct)
		if err != nil {
			return nil, internalf("%s 代理地址无效（%v），请到「设置 → Telegram 代理」修正", label, err)
		}
		transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if cd, ok := dialer.(xproxy.ContextDialer); ok {
				return cd.DialContext(ctx, network, addr)
			}
			return dialer.Dial(network, addr)
		}
	default: // http
		transport.Proxy = http.ProxyURL(pu)
	}
	return &http.Client{Timeout: timeout, Transport: transport}, nil
}

// ---------- 错误分类（对齐 Rust AppError Display / 状态码） ----------

// appError 对齐 Rust AppError：Error() 与 thiserror Display 一致（日志与 job.last_error 用），
// 响应由 writeAppErr 映射（internal 的对外文案恒为「服务器内部错误」）。
type appError struct {
	kind   string // "bad request" | "conflict" | "gone" | "not found" | "internal"
	msg    string // 对外消息（bad request/conflict）或内部详情（internal）
	status int
}

func (e *appError) Error() string {
	switch e.kind {
	case "internal":
		return "internal error: " + e.msg
	case "conflict":
		return "conflict: " + e.msg
	case "bad request":
		return "bad request: " + e.msg
	case "gone":
		return "gone"
	default:
		return "not found"
	}
}

func badReq(msg string) error {
	return &appError{kind: "bad request", msg: msg, status: http.StatusBadRequest}
}
func conflictErr(msg string) error {
	return &appError{kind: "conflict", msg: msg, status: http.StatusConflict}
}
func goneErr() error     { return &appError{kind: "gone", status: http.StatusGone} }
func notFoundErr() error { return &appError{kind: "not found", status: http.StatusNotFound} }

func internalErr(msg string) error {
	return &appError{kind: "internal", msg: msg, status: http.StatusInternalServerError}
}

func internalf(format string, args ...any) error {
	return internalErr(fmt.Sprintf(format, args...))
}

// writeAppErr 把 appError 映射为 HTTP 响应；未知错误按 internal 处理。
func writeAppErr(w http.ResponseWriter, err error) {
	var ae *appError
	if errors.As(err, &ae) {
		switch ae.kind {
		case "bad request":
			writeErr(w, http.StatusBadRequest, ae.msg)
		case "conflict":
			writeErr(w, http.StatusConflict, ae.msg)
		case "gone":
			writeErr(w, http.StatusGone, "资源已丢失（密文文件缺失）")
		case "not found":
			notFound(w)
		default:
			serverErr(w, err) // 记日志 + 「服务器内部错误」（与 Rust Internal 一致）
		}
		return
	}
	serverErr(w, err)
}

// ---------- Telegram Bot API（走代理） ----------

// tgToken 当前 Bot Token（settings 键 tg_bot_token）。
func (a *AdminHandlers) tgToken() string {
	return settings.GetMeta(a.DB, "tg_bot_token")
}

// tgChatID 当前 Chat ID。
func (a *AdminHandlers) tgChatID() string {
	return settings.GetMeta(a.DB, "tg_chat_id")
}

// tgAPICall POST 到 TG API（body + contentType 或 JSON params）。
func (a *AdminHandlers) tgAPICall(method string, body io.Reader, contentType string) (map[string]any, error) {
	client, err := a.tgHTTPClient(60 * time.Second)
	if err != nil {
		return nil, err
	}
	endpoint := "https://api.telegram.org/bot" + a.tgToken() + "/" + method
	if body == nil {
		body = strings.NewReader("{}")
		contentType = "application/json"
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, body)
	if err != nil {
		return nil, internalf("telegram api %s: %v", method, err)
	}
	req.Header.Set("Content-Type", contentType)
	resp, err := client.Do(req)
	if err != nil {
		return nil, internalf("telegram api %s: %v", method, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, internalf("telegram api %s json: %v", method, err)
	}
	var payload struct {
		OK          bool           `json:"ok"`
		Description string         `json:"description"`
		Result      map[string]any `json:"result"`
		Parameters  struct {
			RetryAfter *int64 `json:"retry_after"`
		} `json:"parameters"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, internalf("telegram api %s json: %v", method, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || !payload.OK {
		desc := payload.Description
		if desc == "" {
			desc = "unknown error"
		}
		retry := ""
		if payload.Parameters.RetryAfter != nil {
			retry = fmt.Sprintf("（%ds 后重试）", *payload.Parameters.RetryAfter)
		}
		return nil, badReq(fmt.Sprintf("Telegram 错误：%s%s", desc, retry))
	}
	if payload.Result == nil {
		payload.Result = map[string]any{}
	}
	return payload.Result, nil
}

// tgAPI JSON 参数调用（params=nil → {}）。
func (a *AdminHandlers) tgAPI(method string, params map[string]string) (map[string]any, error) {
	if params == nil {
		params = map[string]string{}
	}
	raw, err := json.Marshal(params)
	if err != nil {
		return nil, internalf("telegram api %s: %v", method, err)
	}
	return a.tgAPICall(method, bytes.NewReader(raw), "application/json")
}

// tgAPIMultipart multipart 调用（build 写入 writer）。
func (a *AdminHandlers) tgAPIMultipart(method string, build func(w *multipart.Writer)) (map[string]any, error) {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	build(w)
	if err := w.Close(); err != nil {
		return nil, internalf("telegram api %s: %v", method, err)
	}
	return a.tgAPICall(method, &buf, w.FormDataContentType())
}

// tgProbe getMe + getChat（只读，不发消息；与 Rust storage::tg_probe 一致）。
func (a *AdminHandlers) tgProbe(token, chatID string) (string, string, error) {
	// 临时覆盖 token/chat（TestTelegram 允许提交未保存的值）——
	// tgAPICall 从 meta 读 token，这里直接内联调用以使用传入值。
	me, err := a.tgCallAs(token, "getMe", nil)
	if err != nil {
		return "", "", err
	}
	username, _ := me["username"].(string)
	chat, err := a.tgCallAs(token, "getChat", map[string]string{"chat_id": chatID})
	if err != nil {
		return "", "", err
	}
	title := ""
	for _, k := range []string{"title", "username", "first_name"} {
		if v, ok := chat[k].(string); ok && v != "" {
			title = v
			break
		}
	}
	if title == "" {
		title = chatID
	}
	return username, title, nil
}

// tgCallAs 用指定 token 调用（不落库）。
func (a *AdminHandlers) tgCallAs(token, method string, params map[string]string) (map[string]any, error) {
	if params == nil {
		params = map[string]string{}
	}
	raw, _ := json.Marshal(params)
	client, err := a.tgHTTPClient(60 * time.Second)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, "https://api.telegram.org/bot"+token+"/"+method, bytes.NewReader(raw))
	if err != nil {
		return nil, internalf("telegram api %s: %v", method, err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, internalf("telegram api %s: %v", method, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, internalf("telegram api %s json: %v", method, err)
	}
	var payload struct {
		OK          bool           `json:"ok"`
		Description string         `json:"description"`
		Result      map[string]any `json:"result"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, internalf("telegram api %s json: %v", method, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || !payload.OK {
		desc := payload.Description
		if desc == "" {
			desc = "unknown error"
		}
		return nil, badReq(fmt.Sprintf("Telegram 错误：%s", desc))
	}
	if payload.Result == nil {
		payload.Result = map[string]any{}
	}
	return payload.Result, nil
}

// tgSendDocument 上传密文到 TG；返回 (file_id, message_id)。
func (a *AdminHandlers) tgSendDocument(token, chatID, filename string, data []byte, caption string) (string, int64, error) {
	client, err := a.tgHTTPClient(60 * time.Second)
	if err != nil {
		return "", 0, err
	}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("chat_id", chatID)
	_ = w.WriteField("caption", caption)
	part, err := w.CreateFormFile("document", filename)
	if err != nil {
		return "", 0, internalf("telegram api sendDocument: %v", err)
	}
	if _, err := part.Write(data); err != nil {
		return "", 0, internalf("telegram api sendDocument: %v", err)
	}
	if err := w.Close(); err != nil {
		return "", 0, internalf("telegram api sendDocument: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, "https://api.telegram.org/bot"+token+"/sendDocument", &buf)
	if err != nil {
		return "", 0, internalf("telegram api sendDocument: %v", err)
	}
	req.Header.Set("Content-Type", w.FormDataContentType())
	resp, err := client.Do(req)
	if err != nil {
		return "", 0, internalf("telegram api sendDocument: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return "", 0, internalf("telegram api sendDocument json: %v", err)
	}
	var payload struct {
		OK          bool           `json:"ok"`
		Description string         `json:"description"`
		Result      map[string]any `json:"result"`
		Parameters  struct {
			RetryAfter *int64 `json:"retry_after"`
		} `json:"parameters"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", 0, internalf("telegram api sendDocument json: %v", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || !payload.OK {
		desc := payload.Description
		if desc == "" {
			desc = "unknown error"
		}
		retry := ""
		if payload.Parameters.RetryAfter != nil {
			retry = fmt.Sprintf("（%ds 后重试）", *payload.Parameters.RetryAfter)
		}
		return "", 0, badReq(fmt.Sprintf("Telegram 错误：%s%s", desc, retry))
	}
	result := payload.Result
	doc, _ := result["document"].(map[string]any)
	if doc == nil {
		return "", 0, internalErr("telegram sendDocument 响应缺少 document")
	}
	fileID, _ := doc["file_id"].(string)
	if fileID == "" {
		return "", 0, internalErr("telegram 响应缺少 file_id")
	}
	var messageID int64
	switch v := result["message_id"].(type) {
	case float64:
		messageID = int64(v)
	}
	return fileID, messageID, nil
}

// tgDownload getFile 回源下载（file_id → 密文 bytes；120s 超时）。
func (a *AdminHandlers) tgDownload(token, fileID string) ([]byte, error) {
	result, err := a.tgCallAs(token, "getFile", map[string]string{"file_id": fileID})
	if err != nil {
		return nil, err
	}
	filePath, _ := result["file_path"].(string)
	if filePath == "" {
		return nil, internalErr("telegram getFile 响应缺少 file_path")
	}
	client, err := a.tgHTTPClient(120 * time.Second)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodGet, "https://api.telegram.org/file/bot"+token+"/"+filePath, nil)
	if err != nil {
		return nil, internalf("telegram 下载失败：%v", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, internalf("telegram 下载失败：%v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, internalf("telegram 下载失败：HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, internalf("telegram 下载失败：%v", err)
	}
	return data, nil
}

// tgDeleteMessage 删除 TG 消息（best-effort，错误由调用方忽略）。
func (a *AdminHandlers) tgDeleteMessage(token, chatID string, messageID int64) error {
	_, err := a.tgCallAs(token, "deleteMessage", map[string]string{
		"chat_id":    chatID,
		"message_id": fmt.Sprintf("%d", messageID),
	})
	return err
}

// probeDirect 测试「直连 TG」是否可达（不走代理；5s 超时）。任何 HTTP 响应都算可用。
func (a *AdminHandlers) probeDirect() bool {
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get("https://api.telegram.org/")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return true
}

// probeViaProxy 测试「当前代理」是否可达 TG；未配置 → nil（JSON null）。
func (a *AdminHandlers) probeViaProxy() (*bool, error) {
	p := a.loadProxy()
	if p.Mode == "none" || p.URL == nil || *p.URL == "" {
		return nil, nil
	}
	client, err := a.tgHTTPClient(6 * time.Second)
	if err != nil {
		return nil, err
	}
	resp, err := client.Get("https://api.telegram.org/")
	ok := err == nil
	if err == nil {
		resp.Body.Close()
	}
	return &ok, nil
}

// ---------- 管理端端点 ----------

// TgProxyPut PUT /api/admin/tg-proxy —— 仅 none/socks5/http；保存后立刻带代理探测一次。
func (a *AdminHandlers) TgProxyPut(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Mode string  `json:"mode"`
		URL  *string `json:"url"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	switch input.Mode {
	case "none":
		if err := a.saveProxy(directProxy()); err != nil {
			dbErr(w, err)
			return
		}
	case "socks5", "http":
		raw := ""
		if input.URL != nil {
			raw = *input.URL
		}
		v, err := validateProxyURL(input.Mode, raw)
		if err != nil {
			writeAppErr(w, err)
			return
		}
		if err := a.saveProxy(TgProxy{Mode: input.Mode, URL: &v}); err != nil {
			dbErr(w, err)
			return
		}
	case "xray":
		writeErr(w, http.StatusBadRequest, "Xray 模式请使用下面的「安装 Xray 并启用」按钮（需要填入境外节点 URI）")
		return
	default:
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("未知代理模式：%s（none | socks5 | http）", input.Mode))
		return
	}
	via, err := a.probeViaProxy()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "proxy": a.loadProxy(), "proxy_ok": via})
}

// TgProxyDelete DELETE /api/admin/tg-proxy —— 关闭用户代理（不删除 Xray）。
func (a *AdminHandlers) TgProxyDelete(w http.ResponseWriter, r *http.Request) {
	cur := a.loadProxy()
	if cur.Mode == "xray" {
		writeErr(w, http.StatusBadRequest, "当前代理是 Xray（本机 SOCKS 入站）。请使用「卸载 Xray」一并清理；若只想暂时停用，可选择 http/none 并保留安装")
		return
	}
	if err := a.saveProxy(directProxy()); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "proxy": a.loadProxy()})
}

// TgProxyProbe POST /api/admin/tg-proxy/probe —— 现场探测（直连 + 当前代理）；不落库。
func (a *AdminHandlers) TgProxyProbe(w http.ResponseWriter, r *http.Request) {
	direct := a.probeDirect()
	via, err := a.probeViaProxy()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"direct_ok": direct,
		"proxy_ok":  via,
		"probed_at": sqliteLocalNow(),
	})
}

// sqliteLocalNow 对齐 SQLite datetime('now','localtime') 格式。
func sqliteLocalNow() string {
	return time.Now().Format("2006-01-02 15:04:05")
}
