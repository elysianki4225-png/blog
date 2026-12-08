package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"strings"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/subtle"
)

const KeyLen = 32 // AES-256

// deriveKey 从主密钥派生子密钥（用于不同用途，如 blog-post-v1）。
func deriveKey(master []byte, purpose []byte) []byte {
	h := sha256.New()
	h.Write(master)
	h.Write(purpose)
	return h.Sum(nil)
}

// EncryptStr 用 AES-256-GCM 加密字符串，返回 base64(nonce || ciphertext)。
func EncryptStr(key []byte, plaintext string) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

// DecryptStr 解密 EncryptStr 生成的字符串。
func DecryptStr(key []byte, data string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonceSize := gcm.NonceSize()
	if len(raw) < nonceSize {
		return "", errors.New("密文太短")
	}
	nonce, ciphertext := raw[:nonceSize], raw[nonceSize:]
	plaintext, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return "", err
	}
	return string(plaintext), nil
}

// HashPassword 用 Argon2id 哈希密码，返回标准字符串。
func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", err
	}
	hash := argon2.IDKey([]byte(password), salt, 1, 64*1024, 4, KeyLen)
	encodedSalt := base64.RawStdEncoding.EncodeToString(salt)
	encodedHash := base64.RawStdEncoding.EncodeToString(hash)
	return "$argon2id$v=19$m=65536,t=1,p=4$" + encodedSalt + "$" + encodedHash, nil
}

// VerifyPassword 验证密码是否匹配 HashPassword 生成的哈希。
func VerifyPassword(password, encodedHash string) bool {
	if !strings.HasPrefix(encodedHash, "$argon2id$") {
		return false
	}
	parts := strings.Split(encodedHash, "$")
	if len(parts) != 6 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false
	}
	hash, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return false
	}
	expected := argon2.IDKey([]byte(password), salt, 1, 64*1024, 4, KeyLen)
	return subtle.ConstantTimeCompare(hash, expected) == 1
}
