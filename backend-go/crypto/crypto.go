// Package crypto 内容加密：AES-256-GCM + Argon2id 密码哈希。
//
// 密钥模型（与 Rust 版 crypto.rs 一致）：
//   - 安装脚本首次启动时生成固定 32 字节主密钥，写入 SECRET_FILE
//     （默认 <upload_dir>/../secret.key，0600）；长度异常时重新生成。
//   - 子密钥派生（域分离）：SHA-256(master || "::" || domain)。
//   - 数据库存 `nonce(12B) || ciphertext` 裸 BLOB，不出现明文。
//
// 密码哈希：Argon2id v19，与 Rust argon2 0.5 默认参数一致
// （m=19456 KiB, t=2, p=1, 输出 32B, salt 16B）；校验时从 PHC 串解析 m/t/p。
package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/crypto/argon2"
)

const (
	KeyLen    = 32 // AES-256
	nonceLen  = 12 // AES-GCM 标准 nonce
	saltLen   = 16
	phcVer    = 19
	// Argon2 默认参数（与 Rust argon2::Params::DEFAULT 一致）
	defMemoryKiB = 19 * 1024 // 19456
	defTime      = 2
	defThreads   = 1
)

// LoadOrCreateKey 加载密钥；文件缺失或长度不对时，生成一个新的并以 0600 写盘。
func LoadOrCreateKey(path string) ([]byte, error) {
	if data, err := os.ReadFile(path); err == nil {
		if len(data) == KeyLen {
			return data, nil
		}
		// 长度异常：重新生成（旧密文将无法解密）
	}
	key := make([]byte, KeyLen)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, fmt.Errorf("生成密钥: %w", err)
	}
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("创建密钥目录: %w", err)
		}
	}
	if err := os.WriteFile(path, key, 0o600); err != nil {
		return nil, fmt.Errorf("写入密钥: %w", err)
	}
	return key, nil
}

// DefaultSecretPath 默认密钥文件路径：优先 SECRET_FILE，否则 <upload_dir>/../secret.key。
func DefaultSecretPath(uploadDir string) string {
	if v := strings.TrimSpace(os.Getenv("SECRET_FILE")); v != "" {
		return v
	}
	parent := filepath.Dir(filepath.Clean(uploadDir))
	if parent == "" || parent == "." {
		return "secret.key"
	}
	return filepath.Join(parent, "secret.key")
}

// DeriveKey 由主密钥派生子密钥（域分离）：SHA-256(key || "::" || domain)。
func DeriveKey(master []byte, domain []byte) []byte {
	h := sha256.New()
	h.Write(master)
	h.Write([]byte("::"))
	h.Write(domain)
	return h.Sum(nil)
}

// PostKey 文章正文子密钥。
func PostKey(master []byte) []byte { return DeriveKey(master, []byte("blog-post-v1")) }

// MediaKey 媒体子密钥。
func MediaKey(master []byte) []byte { return DeriveKey(master, []byte("blog-media-v1")) }

// Encrypt 加密：输出 nonce(12B) || ciphertext。
func Encrypt(key, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, nonceLen)
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	return gcm.Seal(nonce, nonce, plaintext, nil), nil
}

// Decrypt 解密：输入 nonce(12B) || ciphertext。
func Decrypt(key, data []byte) ([]byte, error) {
	if len(data) < nonceLen+16 {
		return nil, errors.New("ciphertext too short")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, data[:nonceLen], data[nonceLen:], nil)
}

// EncryptStr 加密字符串（UTF-8），返回裸 BLOB 字节。
func EncryptStr(key []byte, text string) ([]byte, error) {
	return Encrypt(key, []byte(text))
}

// DecryptStr 解密为字符串。
func DecryptStr(key, data []byte) (string, error) {
	pt, err := Decrypt(key, data)
	if err != nil {
		return "", err
	}
	return string(pt), nil
}

// SHA256Hex 内容寻址：SHA-256 hex。
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// HashPassword 用 Argon2id 哈希密码，返回 PHC 串（Rust argon2 默认参数）。
func HashPassword(password string) (string, error) {
	salt := make([]byte, saltLen)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", err
	}
	hash := argon2.IDKey([]byte(password), salt, defTime, defMemoryKiB, defThreads, KeyLen)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		phcVer, defMemoryKiB, defTime, defThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(hash)), nil
}

// VerifyPassword 校验密码是否匹配 PHC 串。
// 参数（m/t/p）从串里解析 —— 与 Rust 一致：校验用哈希自带的参数，
// 这样 Go 与 Rust 生成的哈希可互相验证。
func VerifyPassword(password, encodedHash string) bool {
	parts := strings.Split(encodedHash, "$")
	// ["", "argon2id", "v=19", "m=..,t=..,p=..", salt, hash]
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	if parts[2] != fmt.Sprintf("v=%d", phcVer) {
		return false
	}
	var m, t uint32
	var p uint8
	for _, kv := range strings.Split(parts[3], ",") {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			return false
		}
		n, err := strconv.ParseUint(v, 10, 32)
		if err != nil {
			return false
		}
		switch k {
		case "m":
			m = uint32(n)
		case "t":
			t = uint32(n)
		case "p":
			p = uint8(n)
		}
	}
	if m == 0 || t == 0 || p == 0 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}
