package handlers

// 域名 / CDN（Cloudflare 小黄云）绑定：校验 + Nginx 配置生成 + 特权应用。
// 对应 Rust domain.rs + modules/domain.rs。
//
// 安全模型：后端以低权限运行，只能「写请求 + 调用 sudo 助手」；
// 助手（root）负责校验、备份、写入 /etc/nginx/sites-available/blog、nginx -t、reload，失败即回滚。

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Cloudflare 橙云回源允许的常见端口（橙云不放行其它端口）。
var (
	cfHTTPPorts  = []uint16{80, 8080, 8880, 2052, 2082, 2086, 2095}
	cfHTTPSPorts = []uint16{443, 2053, 2083, 2087, 2096, 8443}
)

// Cloudflare 节点网段（公开数据）。
var (
	cfV4 = []string{
		"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
		"108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
		"162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
	}
	cfV6 = []string{
		"2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
		"2a06:98c0::/29", "2c0f:f248::/32",
	}
)

var (
	cdns      = []string{"none", "cloudflare", "custom"}
	sslModes  = []string{"auto", "flexible", "full", "strict"}
	ipHeaders = []string{"cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip"}
)

func containsStr(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

func containsU16(list []uint16, v uint16) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// u16ListDebug 复刻 Rust {:?} 对 &[u16] 的输出：[80, 8080, …]
func u16ListDebug(list []uint16) string {
	parts := make([]string, len(list))
	for i, v := range list {
		parts[i] = strconv.FormatUint(uint64(v), 10)
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

// isValidHost 域名校验（与 Rust domain::is_valid_host 一致）。
func isValidHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || len(h) > 253 {
		return false
	}
	labels := strings.Split(h, ".")
	if len(labels) < 2 {
		return false
	}
	for _, label := range labels {
		if label == "" || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}
	tld := labels[len(labels)-1]
	if len(tld) < 2 {
		return false
	}
	for i := 0; i < len(tld); i++ {
		c := tld[i]
		if !(c >= 'a' && c <= 'z') {
			return false
		}
	}
	return true
}

// normalizeDomain 校验 + 规范化；返回 (规范化配置, 警告列表)。
// 错误与警告文案与 Rust domain::normalize 逐字一致。
func normalizeDomain(input domainSettings, backendPort uint16) (domainSettings, []string, error) {
	warnings := []string{}
	s := input
	if s.AdminOrigin != nil {
		ao := *s.AdminOrigin
		s.AdminOrigin = &ao // 深拷贝，避免改到调用方
	}

	s.UserHost = strings.ToLower(strings.TrimSpace(s.UserHost))
	s.AdminHost = strings.ToLower(strings.TrimSpace(s.AdminHost))
	if s.Mode != "ip" {
		s.Mode = "domain"
	}
	if !isValidHost(s.UserHost) {
		return domainSettings{}, nil, badReq(fmt.Sprintf("无效的用户端域名：%s", s.UserHost))
	}
	if s.AdminHost == s.UserHost {
		s.AdminHost = "" // 同名 = 共用 /admin/ 路径
	}
	if s.AdminHost != "" && !isValidHost(s.AdminHost) {
		return domainSettings{}, nil, badReq(fmt.Sprintf("无效的管理端域名：%s", s.AdminHost))
	}
	if !containsStr(cdns, s.CDN) {
		s.CDN = "none"
	}
	if s.CDN != "none" && s.Mode == "ip" {
		s.Mode = "domain"
		warnings = append(warnings, "CDN 代理必须使用域名，已自动切换为域名模式")
	}
	s.CDNName = takeRunes(strings.TrimSpace(s.CDNName), 40)
	if s.CDNName == "" {
		switch s.CDN {
		case "cloudflare":
			s.CDNName = "Cloudflare"
		case "custom":
			s.CDNName = "第三方 CDN"
		}
	}

	// 端口规范化 + 冲突检查
	if !containsStr(sslModes, s.SSLMode) {
		if s.CDN == "none" {
			s.SSLMode = "auto"
		} else {
			s.SSLMode = "flexible"
		}
	}
	if s.CDN == "none" {
		s.SSLMode = "auto"
		s.CFHTTPPort = 80
		s.CFHTTPSPort = 443
	} else {
		if s.SSLMode == "auto" {
			s.SSLMode = "flexible"
		}
		if s.CFHTTPPort == s.CFHTTPSPort {
			return domainSettings{}, nil, badReq("回源 HTTP 与 HTTPS 端口不能相同")
		}
	}
	if s.CFHTTPPort == 0 || s.CFHTTPSPort == 0 {
		return domainSettings{}, nil, badReq("端口必须为 1–65535")
	}
	if s.CFHTTPPort == backendPort || s.CFHTTPSPort == backendPort {
		return domainSettings{}, nil, badReq(fmt.Sprintf("回源端口不能占用后端服务端口 %d", backendPort))
	}
	if s.CDN == "cloudflare" {
		if !containsU16(cfHTTPPorts, s.CFHTTPPort) {
			warnings = append(warnings, fmt.Sprintf("CF 橙云不放行 HTTP %d（常见可用：%s）——除非使用 Spectrum/企业版，否则请改端口",
				s.CFHTTPPort, u16ListDebug(cfHTTPPorts)))
		}
		if !containsU16(cfHTTPSPorts, s.CFHTTPSPort) {
			warnings = append(warnings, fmt.Sprintf("CF 橙云不放行 HTTPS %d（常见可用：%s）——除非使用 Spectrum/企业版，否则请改端口",
				s.CFHTTPSPort, u16ListDebug(cfHTTPSPorts)))
		}
	}
	if !containsStr(ipHeaders, s.RealIPHeader) {
		if s.CDN == "cloudflare" {
			s.RealIPHeader = "cf-connecting-ip"
		} else {
			s.RealIPHeader = "x-forwarded-for"
		}
	}

	// 管理端独立回源
	if s.AdminOrigin != nil {
		admin := s.AdminOrigin
		if s.AdminHost == "" {
			return domainSettings{}, nil, badReq("管理端独立回源需要填写不同的管理端域名")
		}
		if !containsStr(cdns, admin.CDN) {
			admin.CDN = "none"
		}
		if !containsStr(sslModes, admin.SSLMode) {
			if admin.CDN == "none" {
				admin.SSLMode = "auto"
			} else {
				admin.SSLMode = "flexible"
			}
		}
		if admin.CDN == "none" {
			admin.SSLMode = "auto"
			admin.CFHTTPPort = 80
			admin.CFHTTPSPort = 443
		}
		admin.CDNName = takeRunes(strings.TrimSpace(admin.CDNName), 40)
		if admin.CDNName == "" && admin.CDN != "none" {
			if admin.CDN == "cloudflare" {
				admin.CDNName = "Cloudflare"
			} else {
				admin.CDNName = "第三方 CDN"
			}
		}
		if admin.CFHTTPPort == 0 || admin.CFHTTPSPort == 0 {
			return domainSettings{}, nil, badReq("管理端端口必须为 1–65535")
		}
		if admin.CFHTTPPort == admin.CFHTTPSPort {
			return domainSettings{}, nil, badReq("管理端回源 HTTP 与 HTTPS 端口不能相同")
		}
		if admin.CFHTTPPort == backendPort || admin.CFHTTPSPort == backendPort {
			return domainSettings{}, nil, badReq(fmt.Sprintf("管理端回源端口不能占用后端服务端口 %d", backendPort))
		}
		if !containsStr(ipHeaders, admin.RealIPHeader) {
			if admin.CDN == "cloudflare" {
				admin.RealIPHeader = "cf-connecting-ip"
			} else {
				admin.RealIPHeader = "x-forwarded-for"
			}
		}
		// 用户/管理两端不能同端口站同协议
		if s.CFHTTPPort == admin.CFHTTPPort {
			return domainSettings{}, nil, badReq(fmt.Sprintf("用户端与管理端的 HTTP 回源端口冲突（%d）", s.CFHTTPPort))
		}
		if s.CFHTTPSPort == admin.CFHTTPSPort {
			return domainSettings{}, nil, badReq(fmt.Sprintf("用户端与管理端的 HTTPS 回源端口冲突（%d）", s.CFHTTPSPort))
		}
		// 跨协议也不允许同号端口占用
		for _, u := range []uint16{s.CFHTTPPort, s.CFHTTPSPort} {
			for _, ad := range []uint16{admin.CFHTTPPort, admin.CFHTTPSPort} {
				if u == ad {
					return domainSettings{}, nil, badReq(fmt.Sprintf("用户端与管理端回源端口冲突（%d）", u))
				}
			}
		}
		if admin.CDN == "cloudflare" {
			if !containsU16(cfHTTPPorts, admin.CFHTTPPort) {
				warnings = append(warnings, fmt.Sprintf("管理端：CF 橙云不放行 HTTP %d", admin.CFHTTPPort))
			}
			if !containsU16(cfHTTPSPorts, admin.CFHTTPSPort) {
				warnings = append(warnings, fmt.Sprintf("管理端：CF 橙云不放行 HTTPS %d", admin.CFHTTPSPort))
			}
		}
		if admin.SSLMode == "strict" {
			warnings = append(warnings, "管理端 Strict 需要有效 Origin CA 证书（可上传，或填 CF API Token 自动签发）")
		}
	}

	if s.SSLMode == "strict" {
		warnings = append(warnings, "Strict 需要受信源站证书（如 Cloudflare Origin CA），否则回源失败")
	}
	if s.SSLMode == "flexible" {
		warnings = append(warnings, "Flexible 回源为 HTTP，源站不跳转 HTTPS（避免重定向循环）")
	}
	if s.CFOnly && s.CDN != "cloudflare" {
		warnings = append(warnings, "仅允许 CF 节点回源仅在 Cloudflare 模式下生效")
	}
	return s, warnings, nil
}

// takeRunes 截取前 n 个字符（Rust chars().take(n)）。
func takeRunes(s string, n int) string {
	runes := []rune(s)
	if len(runes) <= n {
		return s
	}
	return string(runes[:n])
}

// bindPort 后端监听端口（Bind "host:port"）。
func bindPort(bind string) uint16 {
	_, portStr, err := net.SplitHostPort(bind)
	if err != nil {
		return 8080
	}
	p, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil {
		return 8080
	}
	return uint16(p)
}

// ---------- Nginx 配置生成 ----------

// certPaths 证书路径：cdn=none → certbot；其它 → /var/lib/blog/certs/<which>。
func certPaths(host, which, cdn string) (string, string) {
	if cdn == "none" {
		return fmt.Sprintf("/etc/letsencrypt/live/%s/fullchain.pem", host),
			fmt.Sprintf("/etc/letsencrypt/live/%s/privkey.pem", host)
	}
	return fmt.Sprintf("/var/lib/blog/certs/%s.pem", which),
		fmt.Sprintf("/var/lib/blog/certs/%s.key", which)
}

func domainProxyHeaders(cloudflare bool) []string {
	lines := []string{
		"    proxy_set_header Host $host;",
		"    proxy_set_header X-Real-IP $remote_addr;",
		"    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
		"    proxy_set_header X-Forwarded-Proto $scheme;",
		"    proxy_set_header X-Forwarded-Host $host;",
	}
	if cloudflare {
		// 仅当对端是 CF 节点时才信任该头（set_real_ip_from 保证）
		lines = append(lines, "    proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;")
	}
	return lines
}

func domainSecurityHeaders(hsts bool) []string {
	lines := []string{
		"    add_header X-Content-Type-Options \"nosniff\" always;",
		"    add_header Referrer-Policy \"no-referrer\" always;",
	}
	if hsts {
		lines = append(lines, "    add_header Strict-Transport-Security \"max-age=31536000; includeSubDomains\" always;")
	}
	return lines
}

func cfAllowBlock(indent string) []string {
	lines := []string{}
	for _, r := range cfV4 {
		lines = append(lines, fmt.Sprintf("%s    allow %s;", indent, r))
	}
	for _, r := range cfV6 {
		lines = append(lines, fmt.Sprintf("%s    allow %s;", indent, r))
	}
	lines = append(lines, indent+"    deny all;")
	return lines
}

// renderEndpoint 输出单个入口（用户端/管理端）的 server 块。
func renderEndpoint(out *[]string, host, which string, o originConfig, backendPort uint16) {
	cdnOn := o.CDN != "none"
	cloudflare := o.CDN == "cloudflare"
	hsts := !cdnOn

	proxyLocation := func(indent string) {
		*out = append(*out, fmt.Sprintf("%slocation / {", indent))
		if o.CFOnly && cloudflare {
			// 仅允许 Cloudflare 节点：白名单 + 拒绝直连
			*out = append(*out, cfAllowBlock(indent)...)
		}
		*out = append(*out,
			fmt.Sprintf("%s    proxy_pass http://127.0.0.1:%d;", indent, backendPort),
			indent+"    proxy_http_version 1.1;",
			indent+"    proxy_set_header Connection \"\";",
		)
		for _, line := range domainProxyHeaders(cloudflare) {
			*out = append(*out, indent+line)
		}
		*out = append(*out,
			indent+"    proxy_read_timeout 60s;",
			indent+"}",
		)
		// 静态资源长缓存（与托管约定一致）
		*out = append(*out,
			fmt.Sprintf(`%slocation ~* \.(css|js|svg|png|jpe?g|webp|woff2?)$ {`, indent),
			fmt.Sprintf("%s    proxy_pass http://127.0.0.1:%d;", indent, backendPort),
			indent+"    add_header Cache-Control \"public, max-age=604800\";",
			indent+"    expires 7d;",
			indent+"}",
		)
	}

	server := func(port uint16, tls *[2]string) {
		*out = append(*out, "")
		if tls != nil {
			*out = append(*out,
				"server {",
				fmt.Sprintf("    listen %d ssl;", port),
				fmt.Sprintf("    listen [::]:%d ssl;", port),
				fmt.Sprintf("    server_name %s;", host),
				fmt.Sprintf("    ssl_certificate     %s;", tls[0]),
				fmt.Sprintf("    ssl_certificate_key %s;", tls[1]),
				"    ssl_protocols TLSv1.2 TLSv1.3;",
				"    ssl_prefer_server_ciphers off;",
			)
		} else {
			*out = append(*out,
				"server {",
				fmt.Sprintf("    listen %d;", port),
				fmt.Sprintf("    listen [::]:%d;", port),
				fmt.Sprintf("    server_name %s;", host),
			)
		}
		// 媒体上传上限（图片 ≤8MB + multipart 开销）——覆盖 install.sh 默认值
		*out = append(*out, "    client_max_body_size 16m;")
		if cloudflare {
			for _, r := range cfV4 {
				*out = append(*out, fmt.Sprintf("    set_real_ip_from %s;", r))
			}
			for _, r := range cfV6 {
				*out = append(*out, fmt.Sprintf("    set_real_ip_from %s;", r))
			}
			*out = append(*out, fmt.Sprintf("    real_ip_header %s;", o.RealIPHeader))
		}
		*out = append(*out, domainSecurityHeaders(hsts)...)
		proxyLocation("    ")
		*out = append(*out, "}")
	}

	if !cdnOn {
		// HTTP → HTTPS 跳转（域名模式）
		*out = append(*out,
			"",
			"server {",
			"    listen 80;",
			"    listen [::]:80;",
			fmt.Sprintf("    server_name %s;", host),
			"    location /.well-known/acme-challenge/ { root /var/www/certbot; }",
			fmt.Sprintf("    location / { return 301 https://%s$request_uri; }", host),
			"}",
		)
		// HTTPS（certbot 路径，与 install.sh 的 acme 模式一致）
		cert, key := certPaths(host, which, o.CDN)
		server(443, &[2]string{cert, key})
		return
	}

	switch o.SSLMode {
	case "flexible":
		// 明文回源 HTTP，不做跳转（避免循环）
		server(o.CFHTTPPort, nil)
	default:
		// Full / Strict：HTTPS 回源
		cert, key := certPaths(host, which, o.CDN)
		server(o.CFHTTPSPort, &[2]string{cert, key})
		// 同时保留明文 HTTP 入口（CF 灵活回源兼容，或直连诊断用），301 → https
		portSuffix := ""
		if o.CFHTTPSPort != 443 {
			portSuffix = fmt.Sprintf(":%d", o.CFHTTPSPort)
		}
		*out = append(*out,
			"",
			"server {",
			fmt.Sprintf("    listen %d;", o.CFHTTPPort),
			fmt.Sprintf("    listen [::]:%d;", o.CFHTTPPort),
			fmt.Sprintf("    server_name %s;", host),
			"    location /.well-known/acme-challenge/ { root /var/www/certbot; }",
			fmt.Sprintf("    location / { return 301 https://%s%s$request_uri; }", host, portSuffix),
			"}",
		)
	}
}

// buildNginx 生成完整 Nginx 站点配置（/etc/nginx/sites-available/blog）。
func buildNginx(s domainSettings, backendPort uint16) string {
	out := []string{
		"# 由博客管理面板生成 —— 不要手工编辑（下次「应用更改」会整体覆盖）",
		fmt.Sprintf("# 生成时间：unix:%d", time.Now().Unix()),
		"",
	}
	user := originConfig{
		CDN: s.CDN, CDNName: s.CDNName, SSLMode: s.SSLMode,
		CFHTTPPort: s.CFHTTPPort, CFHTTPSPort: s.CFHTTPSPort,
		RealIPHeader: s.RealIPHeader, CFOnly: s.CFOnly,
	}
	renderEndpoint(&out, s.UserHost, "user", user, backendPort)

	if s.AdminHost != "" {
		admin := user
		if s.AdminOrigin != nil {
			admin = *s.AdminOrigin
		}
		renderEndpoint(&out, s.AdminHost, "admin", admin, backendPort)
	}
	return strings.Join(out, "\n") + "\n"
}

// ---------- 管理端端点 ----------

// DomainPut PUT /api/admin/domain —— 校验并保存（不应用）。
func (a *AdminHandlers) DomainPut(w http.ResponseWriter, r *http.Request) {
	var input domainSettings
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	norm, warnings, err := normalizeDomain(input, bindPort(a.Cfg.Bind))
	if err != nil {
		writeAppErr(w, err)
		return
	}
	raw, err := json.Marshal(norm)
	if err != nil {
		serverErr(w, err)
		return
	}
	if err := a.setMeta("domain_config", string(raw)); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "settings": norm, "warnings": warnings})
}

// DomainPreview POST /api/admin/domain/preview —— 生成 Nginx 配置预览（不落盘）。
func (a *AdminHandlers) DomainPreview(w http.ResponseWriter, r *http.Request) {
	var input domainSettings
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	norm, warnings, err := normalizeDomain(input, bindPort(a.Cfg.Bind))
	if err != nil {
		writeAppErr(w, err)
		return
	}
	nginx := buildNginx(norm, bindPort(a.Cfg.Bind))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "nginx": nginx, "warnings": warnings})
}

// DomainApply POST /api/admin/domain/apply —— 校验 → 暂存证书 → sudo 助手应用 → 成功才持久化。
func (a *AdminHandlers) DomainApply(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Settings domainSettings          `json:"settings"`
		Certs    map[string]certPairJSON `json:"certs"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	backendPort := bindPort(a.Cfg.Bind)
	norm, warnings, err := normalizeDomain(input.Settings, backendPort)
	if err != nil {
		writeAppErr(w, err)
		return
	}

	stateDir := domainStateDir(a.Cfg)
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		serverErr(w, err)
		return
	}
	staged := []string{}
	for which, pair := range input.Certs {
		if which != "user" && which != "admin" {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("未知证书入口：%s", which))
			return
		}
		pem := strings.TrimSpace(pair.CertPEM)
		key := strings.TrimSpace(pair.KeyPEM)
		if !strings.Contains(pem, "BEGIN CERTIFICATE") {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("%s 证书不是有效的 PEM", which))
			return
		}
		if !strings.Contains(key, "PRIVATE KEY") {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("%s 私钥不是有效的 PEM", which))
			return
		}
		pemPath := filepath.Join(stateDir, fmt.Sprintf("cert-request-%s.pem", which))
		keyPath := filepath.Join(stateDir, fmt.Sprintf("cert-request-%s.key", which))
		if err := writePrivate(pemPath, []byte(pem+"\n"), 0o600); err != nil {
			serverErr(w, internalErr(err.Error()))
			return
		}
		if err := writePrivate(keyPath, []byte(key+"\n"), 0o600); err != nil {
			serverErr(w, internalErr(err.Error()))
			return
		}
		staged = append(staged, which)
	}
	// Full/Strict 需要证书：要么已暂存，要么磁盘上已有
	certState := func(which string) bool {
		for _, s := range staged {
			if s == which {
				return true
			}
		}
		if fileExists(filepath.Join(stateDir, "certs", which+".pem")) {
			return true
		}
		if fileExists("/etc/ssl/blog/origin.pem") {
			return true
		}
		return whichHostCertExists(norm, which)
	}
	nginx := buildNginx(norm, backendPort)
	requestID := fmt.Sprintf("%d", time.Now().UnixMilli())
	request := map[string]any{
		"id":       requestID,
		"settings": norm,
		"nginx":    nginx,
		"hosts": map[string]string{
			"user":  input.Settings.UserHost,
			"admin": input.Settings.AdminHost,
		},
		"staged": staged,
		"certChecks": map[string]bool{
			"user":  certState("user"),
			"admin": certState("admin"),
		},
		"warnings": warnings,
	}
	reqRaw, err := json.MarshalIndent(request, "", "  ")
	if err != nil {
		serverErr(w, err)
		return
	}
	requestPath := filepath.Join(stateDir, "domain-request.json")
	if err := writePrivate(requestPath, reqRaw, 0o600); err != nil {
		serverErr(w, internalErr(err.Error()))
		return
	}

	// 调用 root 助手：写盘 → nginx -t → reload → 失败回滚
	helper := domainHelperPath()
	if !fileExists(helper) {
		serverErr(w, internalErr(fmt.Sprintf("未安装域名应用助手 %s（请重新运行 deploy/install.sh 后再试）", helper)))
		return
	}
	result, exitOK, stderr, runErr := runDomainHelper(helper, requestPath, 60)
	if runErr != nil {
		writeAppErr(w, runErr)
		return
	}
	okResult := false
	if v, ok := result["ok"].(bool); ok {
		okResult = v
	}
	if exitOK && okResult {
		raw, err := json.Marshal(norm)
		if err == nil {
			_ = a.setMeta("domain_config", string(raw))
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": result, "warnings": warnings})
		return
	}
	errMsg := ""
	if v, ok := result["error"].(string); ok && v != "" {
		errMsg = v
	} else {
		runes := []rune(stderr)
		if len(runes) > 400 {
			errMsg = string(runes[:400])
		} else {
			errMsg = stderr
		}
	}
	serverErr(w, internalErr(fmt.Sprintf("域名应用失败（已回滚）：%s", errMsg)))
}

// certPairJSON 申请请求里的证书对（camelCase）。
type certPairJSON struct {
	CertPEM string `json:"certPem"`
	KeyPEM  string `json:"keyPem"`
}

// whichHostCertExists certbot 证书是否已就位。
func whichHostCertExists(s domainSettings, which string) bool {
	host := s.UserHost
	if which == "admin" {
		host = s.AdminHost
	}
	if host == "" {
		return false
	}
	return fileExists(fmt.Sprintf("/etc/letsencrypt/live/%s/fullchain.pem", host))
}

// runDomainHelper 以 sudo -n 调用域名助手。
// 返回 (结果 JSON 可能为 nil, 助手退出是否成功, stderr, 硬错误)。
// 超时/无法启动/结果不是 JSON 为硬错误；「没写出结果」不是硬错误（走失败分支报 stderr）。
func runDomainHelper(helper, requestPath string, timeoutSecs int64) (map[string]any, bool, string, error) {
	resultPath := filepath.Join(filepath.Dir(requestPath), "domain-result.json")
	_ = os.Remove(resultPath) // 避免读到陈旧结果
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSecs)*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sudo", "-n", helper, requestPath)
	stderrBuf := &strings.Builder{}
	cmd.Stderr = stderrBuf
	runErr := cmd.Run()
	stderr := stderrBuf.String()
	if ctx.Err() == context.DeadlineExceeded {
		return nil, false, stderr, internalErr("域名应用助手超时（60s），未确认配置是否生效")
	}
	exitOK := runErr == nil
	if runErr != nil && cmd.ProcessState == nil {
		return nil, false, stderr, internalf("无法调用 sudo %s：%v", helper, runErr)
	}
	data, err := os.ReadFile(resultPath)
	if err != nil {
		return nil, exitOK, stderr, nil // 没写出结果 → 失败分支用 stderr
	}
	var result map[string]any
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, false, stderr, internalErr(fmt.Sprintf("域名助手结果不是合法 JSON：%v", err))
	}
	return result, exitOK, stderr, nil
}
