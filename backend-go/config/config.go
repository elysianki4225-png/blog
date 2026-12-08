package config

import (
	"net"
	"os"
	"strconv"
	"strings"
)

// Config 运行时配置，全部来自环境变量（systemd 通过 EnvironmentFile 注入）。
type Config struct {
	Bind               string
	DatabaseURL        string
	StaticDir          string
	PublicBaseURL      string
	SiteName           string
	CookieSecure       bool
	SiteAccent         string
	UploadDir          string
	FTSEnabled         bool
	AdminPassword      string
	ResetAdminPassword string
	TGNetwork          string
	TGDirect           string
}

const defaultAccent = "#3b82f6"

func isHexColor(v string) bool {
	if len(v) != 7 || v[0] != '#' {
		return false
	}
	for _, c := range v[1:] {
		if !isHexDigit(c) {
			return false
		}
	}
	return true
}

func isHexDigit(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func getenvBool(key string, def bool) bool {
	v := strings.ToLower(strings.TrimSpace(getenv(key, "")))
	if v == "" {
		return def
	}
	return v != "0" && v != "false" && v != "off" && v != "no"
}

func FromEnv() Config {
	bind := getenv("BIND", "127.0.0.1:8080")
	if _, _, err := net.SplitHostPort(bind); err != nil {
		bind = "127.0.0.1:8080"
	}

	databaseURL := getenv("DATABASE_URL", "sqlite:blog.db")
	staticDir := getenv("STATIC_DIR", "docs")
	publicBaseURL := strings.TrimRight(getenv("PUBLIC_BASE_URL", "http://localhost:8080"), "/")
	siteName := strings.TrimSpace(getenv("SITE_NAME", ""))
	if siteName == "" {
		siteName = "我的博客"
	}

	siteAccent := strings.ToLower(strings.TrimSpace(getenv("ACCENT", "")))
	if !isHexColor(siteAccent) {
		siteAccent = defaultAccent
	}

	ftsEnabled := getenvBool("FTS_ENABLED", true)
	uploadDir := strings.TrimSpace(getenv("UPLOAD_DIR", ""))
	if uploadDir == "" {
		uploadDir = "data/uploads"
	}
	cookieSecure := getenvBool("COOKIE_SECURE", false)

	adminPassword := strings.TrimSpace(getenv("ADMIN_PASSWORD", ""))
	resetAdminPassword := strings.TrimSpace(getenv("RESET_ADMIN_PASSWORD", ""))

	tgNetwork := strings.ToLower(strings.TrimSpace(getenv("BLOG_TG_NETWORK", "")))
	if tgNetwork != "cn" && tgNetwork != "intl" && tgNetwork != "unknown" {
		tgNetwork = "unknown"
	}
	tgDirect := strings.ToLower(strings.TrimSpace(getenv("BLOG_TG_DIRECT", "")))
	if tgDirect != "ok" && tgDirect != "fail" && tgDirect != "unknown" {
		tgDirect = "unknown"
	}

	port := ":8080"
	if _, p, err := net.SplitHostPort(bind); err == nil && p != "" {
		port = ":" + p
	}

	return Config{
		Bind:               port,
		DatabaseURL:        databaseURL,
		StaticDir:          staticDir,
		PublicBaseURL:      publicBaseURL,
		SiteName:           siteName,
		CookieSecure:       cookieSecure,
		SiteAccent:         siteAccent,
		UploadDir:          uploadDir,
		FTSEnabled:         ftsEnabled,
		AdminPassword:      adminPassword,
		ResetAdminPassword: resetAdminPassword,
		TGNetwork:          tgNetwork,
		TGDirect:           tgDirect,
	}
}

func (c *Config) IsTCP() bool {
	_, _, err := net.SplitHostPort(c.Bind)
	return err == nil
}
