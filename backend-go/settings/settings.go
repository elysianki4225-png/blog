// Package settings 站点设置：meta 表读写、公共视图（view）、应用（apply）。
//
// 对应 Rust backend/src/settings.rs：
//   - Load: 按 meta 读取，缺键回落 cfg/默认值
//   - EnsureSiteDefaults: 仅当键不存在时写入 site_name/site_accent/storage_mode
//   - Apply: 先合并校验，全部合法才统一写库，返回 View
//   - View: 对外 JSON（tg_bot_token 只回掩码 hint）
//   - 社交链接存 `site_social_{github,telegram,email,qq}_{url,on}` 两键
package settings

import (
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"
)

// 默认值（与 Rust settings.rs DEFAULT_ACCENT 一致）
const (
	DefaultAccent      = "#0b57d0"
	DefaultSiteName    = "Elysian Blog"
	DefaultStorageMode = "disk"
)

// SocialLink 社交链接项 {url, on}。
type SocialLink struct {
	URL string `json:"url"`
	On  bool   `json:"on"`
}

// SocialLinks 社交链接组 {github, telegram, email, qq}。
type SocialLinks struct {
	GitHub   SocialLink `json:"github"`
	Telegram SocialLink `json:"telegram"`
	Email    SocialLink `json:"email"`
	QQ       SocialLink `json:"qq"`
}

// SiteSettings 内部全量设置。
type SiteSettings struct {
	SiteName        string
	SiteAccent      string
	TGBotToken      string
	TGChatID        string
	SetupCompleted  bool
	ProfileName     string
	ProfileBio      string
	ProfileAvatar   string
	StorageMode     string
	Socials         SocialLinks
}

// SiteSettingsView 对外 JSON（token 只出 hint）。
type SiteSettingsView struct {
	SiteName       string      `json:"site_name"`
	Accent         string      `json:"accent"`
	StorageMode    string      `json:"storage_mode"`
	TGChatID       string      `json:"tg_chat_id"`
	TGBotTokenSet  bool        `json:"tg_bot_token_set"`
	TGBotTokenHint string      `json:"tg_bot_token_hint"`
	SetupCompleted bool        `json:"setup_completed"`
	Socials        SocialLinks `json:"socials"`
	ProfileName    string      `json:"profile_name"`
	ProfileBio     string      `json:"profile_bio"`
	ProfileAvatar  string      `json:"profile_avatar_url"`
}

// UpdateSiteInput PUT /api/admin/settings 的输入（指针区分「未提供」与「空值」）。
type UpdateSiteInput struct {
	SiteName       *string `json:"site_name"`
	Accent         *string `json:"accent"`
	StorageMode    *string `json:"storage_mode"`
	TGBotToken     *string `json:"tg_bot_token"`
	TGChatID       *string `json:"tg_chat_id"`
	SetupCompleted *bool   `json:"setup_completed"`
	ProfileName    *string `json:"profile_name"`
	ProfileBio     *string `json:"profile_bio"`
	ProfileAvatar  *string `json:"profile_avatar_url"`
	// 页脚社交链接（平铺字段，与 Rust UpdateSiteInput 一致）
	SocialGitHubURL    *string `json:"social_github_url"`
	SocialGitHubOn     *bool   `json:"social_github_on"`
	SocialTelegramURL  *string `json:"social_telegram_url"`
	SocialTelegramOn   *bool   `json:"social_telegram_on"`
	SocialEmailURL     *string `json:"social_email_url"`
	SocialEmailOn      *bool   `json:"social_email_on"`
	SocialQQURL        *string `json:"social_qq_url"`
	SocialQQOn         *bool   `json:"social_qq_on"`
}

// Fallbacks cfg 缺省（load 的回落值：SITE_NAME / ACCENT 环境）。
type Fallbacks struct {
	SiteName   string
	SiteAccent string
}

func getMeta(db *sql.DB, key string) *string {
	var v string
	if err := db.QueryRow("SELECT value FROM meta WHERE key = ?", key).Scan(&v); err != nil {
		return nil
	}
	return &v
}

func setMeta(db *sql.DB, key, value string) error {
	_, err := db.Exec(`INSERT INTO meta (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}

func getOr(db *sql.DB, key, def string) string {
	if v := getMeta(db, key); v != nil {
		return *v
	}
	return def
}

// Load 读取全部设置，缺键回落（对应 Rust settings::load）。
func Load(db *sql.DB, fb Fallbacks) SiteSettings {
	siteName := fb.SiteName
	if siteName == "" {
		siteName = DefaultSiteName
	}
	accent := fb.SiteAccent
	if accent == "" {
		accent = DefaultAccent
	}
	s := SiteSettings{
		SiteName:        getOr(db, "site_name", siteName),
		SiteAccent:      getOr(db, "site_accent", accent),
		StorageMode:     getOr(db, "storage_mode", DefaultStorageMode),
		TGBotToken:      getOr(db, "tg_bot_token", ""),
		TGChatID:        getOr(db, "tg_chat_id", ""),
		SetupCompleted:  getOr(db, "setup_completed", "0") == "1",
		ProfileName:     getOr(db, "profile_name", ""),
		ProfileBio:      getOr(db, "profile_bio", ""),
		ProfileAvatar:   getOr(db, "profile_avatar_url", ""),
	}
	for _, it := range []struct {
		key string
		dst *SocialLink
	}{
		{"github", &s.Socials.GitHub},
		{"telegram", &s.Socials.Telegram},
		{"email", &s.Socials.Email},
		{"qq", &s.Socials.QQ},
	} {
		it.dst.URL = getOr(db, "site_social_"+it.key+"_url", "")
		it.dst.On = getOr(db, "site_social_"+it.key+"_on", "0") == "1"
	}
	return s
}

// View 转对外视图（hint 与 Rust 一致：trim 后 >6 字节 → "••••••"+末 4 字节）。
func View(s SiteSettings) SiteSettingsView {
	token := strings.TrimSpace(s.TGBotToken)
	hint := ""
	if len(token) > 6 {
		hint = "••••••" + token[len(token)-4:]
	} else if token != "" {
		hint = "••••••"
	}
	return SiteSettingsView{
		SiteName:       s.SiteName,
		Accent:         s.SiteAccent,
		StorageMode:    s.StorageMode,
		TGChatID:       s.TGChatID,
		TGBotTokenSet:  token != "",
		TGBotTokenHint: hint,
		SetupCompleted: s.SetupCompleted,
		Socials:        s.Socials,
		ProfileName:    s.ProfileName,
		ProfileBio:     s.ProfileBio,
		ProfileAvatar:  s.ProfileAvatar,
	}
}

// EnsureSiteDefaults 首次启动写入缺省值（不覆盖已有值）。
func EnsureSiteDefaults(db *sql.DB, fb Fallbacks) error {
	if getMeta(db, "site_name") == nil {
		name := fb.SiteName
		if name == "" {
			name = DefaultSiteName
		}
		if err := setMeta(db, "site_name", name); err != nil {
			return err
		}
	}
	if getMeta(db, "site_accent") == nil {
		accent := fb.SiteAccent
		if accent == "" {
			accent = DefaultAccent
		}
		if err := setMeta(db, "site_accent", accent); err != nil {
			return err
		}
	}
	if getMeta(db, "storage_mode") == nil {
		return setMeta(db, "storage_mode", DefaultStorageMode)
	}
	return nil
}

// isHexColor #RRGGBB。
func isHexColor(s string) bool {
	if len(s) != 7 || s[0] != '#' {
		return false
	}
	for _, c := range s[1:] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

// validateSocialURL 社交链接校验（Rust SocialLink::validated）。
func validateSocialURL(input string) (string, error) {
	v := strings.TrimSpace(input)
	if utf8.RuneCountInString(v) > 300 {
		return "", errors.New("社交链接过长（最多 300 字符）")
	}
	if pos := strings.Index(v, "://"); pos >= 0 {
		scheme := v[:pos]
		ok := scheme == "http" || scheme == "https" || scheme == "mailto" || scheme == "tencent" || scheme == "tg"
		if !ok {
			return "", errors.New("社交链接只支持 http(s)://、mailto:、tencent://、tg://（或直接填邮箱地址）")
		}
	}
	return v, nil
}

// validateAvatar 头像地址校验（Rust validated_avatar）。
func validateAvatar(input string) (string, error) {
	v := strings.TrimSpace(input)
	if v == "" {
		return "", nil
	}
	if utf8.RuneCountInString(v) > 300 {
		return "", errors.New("头像地址过长（最多 300 字符）")
	}
	okInternal := strings.HasPrefix(v, "/api/media/")
	okRemote := false
	if pos := strings.Index(v, "://"); pos >= 0 {
		scheme := v[:pos]
		okRemote = scheme == "http" || scheme == "https"
	}
	if !okInternal && !okRemote {
		return "", errors.New("头像只支持 /api/media/ 内部路径或 http(s):// 外链（或清空恢复默认）")
	}
	return v, nil
}

// Apply 校验并写入全部设置，返回合并后的设置（对应 Rust settings::apply）。
func Apply(db *sql.DB, fb Fallbacks, input UpdateSiteInput) (SiteSettings, error) {
	cur := Load(db, fb)

	if input.SiteName != nil {
		name := strings.TrimSpace(*input.SiteName)
		if name == "" || utf8.RuneCountInString(name) > 80 {
			return SiteSettings{}, errors.New("站点名不能为空且不超过 80 个字符")
		}
		cur.SiteName = name
	}
	if input.Accent != nil {
		accent := strings.ToLower(strings.TrimSpace(*input.Accent))
		if !isHexColor(accent) {
			return SiteSettings{}, errors.New("主题色需要 #RRGGBB 形式")
		}
		cur.SiteAccent = accent
	}
	if input.StorageMode != nil {
		m := strings.ToLower(strings.TrimSpace(*input.StorageMode))
		if m != "disk" && m != "telegram" {
			return SiteSettings{}, errors.New("storage_mode 只能是 disk 或 telegram")
		}
		cur.StorageMode = m
	}
	if input.TGBotToken != nil {
		cur.TGBotToken = strings.TrimSpace(*input.TGBotToken)
	}
	if input.TGChatID != nil {
		cur.TGChatID = strings.TrimSpace(*input.TGChatID)
	}
	if input.SetupCompleted != nil {
		cur.SetupCompleted = *input.SetupCompleted
	}
	if input.ProfileName != nil {
		name := strings.TrimSpace(*input.ProfileName)
		if utf8.RuneCountInString(name) > 40 {
			return SiteSettings{}, errors.New("名字最多 40 个字符")
		}
		cur.ProfileName = name
	}
	if input.ProfileBio != nil {
		bio := strings.TrimSpace(*input.ProfileBio)
		if utf8.RuneCountInString(bio) > 140 {
			return SiteSettings{}, errors.New("简介最多 140 个字符")
		}
		cur.ProfileBio = bio
	}
	if input.ProfileAvatar != nil {
		v, err := validateAvatar(*input.ProfileAvatar)
		if err != nil {
			return SiteSettings{}, err
		}
		cur.ProfileAvatar = v
	}
	// 页脚社交链接（可开关、可清空）
	type pair struct {
		url **string
		on  **bool
		dst *SocialLink
	}
	for _, sf := range []pair{
		{&input.SocialGitHubURL, &input.SocialGitHubOn, &cur.Socials.GitHub},
		{&input.SocialTelegramURL, &input.SocialTelegramOn, &cur.Socials.Telegram},
		{&input.SocialEmailURL, &input.SocialEmailOn, &cur.Socials.Email},
		{&input.SocialQQURL, &input.SocialQQOn, &cur.Socials.QQ},
	} {
		if *sf.url != nil {
			v, err := validateSocialURL(**sf.url)
			if err != nil {
				return SiteSettings{}, err
			}
			sf.dst.URL = v
		}
		if *sf.on != nil {
			sf.dst.On = **sf.on
		}
	}
	// telegram 模式必须具备 token + chat_id
	if cur.StorageMode == "telegram" && (cur.TGBotToken == "" || cur.TGChatID == "") {
		return SiteSettings{}, errors.New("Telegram 存储需要 Bot Token 和 Chat ID")
	}

	// 全部校验通过后统一写库
	tx, err := db.Begin()
	if err != nil {
		return SiteSettings{}, err
	}
	writes := []struct{ k, v string }{
		{"site_name", cur.SiteName},
		{"site_accent", cur.SiteAccent},
		{"storage_mode", cur.StorageMode},
		{"tg_bot_token", cur.TGBotToken},
		{"tg_chat_id", cur.TGChatID},
		{"setup_completed", boolMeta(cur.SetupCompleted)},
		{"profile_name", cur.ProfileName},
		{"profile_bio", cur.ProfileBio},
		{"profile_avatar_url", cur.ProfileAvatar},
	}
	for _, w := range writes {
		if _, err := tx.Exec(`INSERT INTO meta (key, value) VALUES (?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, w.k, w.v); err != nil {
			tx.Rollback()
			return SiteSettings{}, err
		}
	}
	for _, it := range []struct {
		key string
		link SocialLink
	}{
		{"github", cur.Socials.GitHub},
		{"telegram", cur.Socials.Telegram},
		{"email", cur.Socials.Email},
		{"qq", cur.Socials.QQ},
	} {
		for _, kv := range [][2]string{
			{"site_social_" + it.key + "_url", it.link.URL},
			{"site_social_" + it.key + "_on", boolMeta(it.link.On)},
		} {
			if _, err := tx.Exec(`INSERT INTO meta (key, value) VALUES (?, ?)
				ON CONFLICT(key) DO UPDATE SET value = excluded.value`, kv[0], kv[1]); err != nil {
				tx.Rollback()
				return SiteSettings{}, err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return SiteSettings{}, err
	}
	return cur, nil
}

func boolMeta(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

// TelegramConfigured 读取并校验 Telegram 配置（token + chat id）。
func TelegramConfigured(db *sql.DB) (string, string, bool) {
	token := getOr(db, "tg_bot_token", "")
	chat := getOr(db, "tg_chat_id", "")
	return token, chat, token != "" && chat != ""
}

// GetMeta 读 meta（供其它模块复用，缺键返回空串）。
func GetMeta(db *sql.DB, key string) string { return getOr(db, key, "") }

// SetMeta 写 meta。
func SetMeta(db *sql.DB, key, value string) error { return setMeta(db, key, value) }
