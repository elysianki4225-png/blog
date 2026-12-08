package handlers

// 通行密钥 / 安全密钥（WebAuthn / FIDO2）。
// 对应 Rust modules/admin/passkey.rs（挑战一次性、5 分钟失效、内存驻留）。
//
// 注册（需会话）：
//   POST /api/admin/passkeys/register/start → 生成注册挑战
//   POST /api/admin/passkeys/register/finish → 校验并保存公钥
// 登录（公开；与密码登录并列，签发同一会话体系）：
//   POST /api/admin/passkeys/login/start / finish
//
// 存储格式与 Rust webauthn-rs 的 Passkey JSON 兼容（子集）：
//   {"cred":{"cred_id":"<b64u>","cred":{"type_":"ES256","key":{"EC_EC2":{...}}},"counter":N,"transports":[...]}}
// 浏览器侧二进制字段均为 base64url（无填充）。

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const challengeTTL = 300 * time.Second

// ---------- 挑战存储 ----------

type passkeyChallenge struct {
	kind      string // "register" | "login"
	challenge []byte
	rpID      string
	origin    string
	userID    []byte // register 用（admin 唯一 id 的字节形式）
	createdAt time.Time
}

// challengeStore 未完成的 WebAuthn 挑战（一次性消费、TTL 扫描）。
type challengeStore struct {
	mu sync.Mutex
	m  map[string]*passkeyChallenge
}

func newChallengeStore() *challengeStore {
	return &challengeStore{m: map[string]*passkeyChallenge{}}
}

func (s *challengeStore) sweepLocked(now time.Time) {
	for k, v := range s.m {
		if now.Sub(v.createdAt) >= challengeTTL {
			delete(s.m, k)
		}
	}
}

// ---------- base64url 工具 ----------

func b64uEncode(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func b64uDecode(s string) ([]byte, error) {
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil {
		return nil, badReq("安全密钥凭据编码不正确")
	}
	return b, nil
}

// ---------- WebAuthn 站点上下文（rp / origin） ----------

// webauthnSite 从 PUBLIC_BASE_URL 推导 (rpID, origin)；无域名（IP）→ 未启用。
func (a *AdminHandlers) webauthnSite() (string, string, error) {
	disabled := badReq("安全密钥未启用：当前站点没有可用于 WebAuthn 的域名（PUBLIC_BASE_URL 需要配置为域名地址，而不是 IP）")
	u, err := url.Parse(a.Cfg.PublicBaseURL)
	if err != nil {
		return "", "", disabled
	}
	hostname := u.Hostname()
	if hostname == "" {
		return "", "", disabled
	}
	if strings.Contains(hostname, ":") { // IPv6 字面量
		return "", "", disabled
	}
	if ipErr := parseIPLiteral(hostname); ipErr {
		return "", "", disabled
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", disabled
	}
	originHost := strings.ToLower(hostname)
	if port := u.Port(); port != "" && !((scheme == "http" && port == "80") || (scheme == "https" && port == "443")) {
		originHost += ":" + port
	}
	return strings.ToLower(hostname), scheme + "://" + originHost, nil
}

// parseIPLiteral 是否为 IP 字面量（Rust url::domain() 对 IP 返回 None）。
func parseIPLiteral(host string) bool {
	// 简单判定：纯数字点分 或 含冒号
	if strings.Contains(host, ":") {
		return true
	}
	parts := strings.Split(host, ".")
	if len(parts) == 4 {
		allNum := true
		for _, p := range parts {
			if p == "" {
				allNum = false
				break
			}
			for _, c := range p {
				if c < '0' || c > '9' {
					allNum = false
					break
				}
			}
		}
		if allNum {
			return true
		}
	}
	return false
}

// ---------- admin 唯一用户 id（meta: admin_user_unique_id） ----------

func (a *AdminHandlers) adminUniqueID() ([]byte, error) {
	const key = "admin_user_unique_id"
	if raw, ok := a.getMeta(key); ok {
		if b, err := hex.DecodeString(strings.ReplaceAll(raw, "-", "")); err == nil && len(b) == 16 {
			return b, nil
		}
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return nil, internalErr(err.Error())
	}
	id[6] = 0x40 | (id[6] & 0x0f) // version 4
	id[8] = 0x80 | (id[8] & 0x3f) // variant
	if err := a.setMeta(key, uuidString(id)); err != nil {
		return nil, err
	}
	return id, nil
}

func uuidString(b []byte) string {
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// ---------- 已存凭据（Rust Passkey JSON 兼容子集） ----------

// storedPasskey 已注册凭据的可解析子集。
type storedPasskey struct {
	CredID     []byte
	Alg        string // "ES256" | "ES384" | "ES521" | "RS256" | "EDDSA" …
	Key        coseKey
	Counter    uint32
	Transports []string
	Raw        map[string]any // 原始 JSON（回写 counter 用）
}

// coseKey COSE 公钥（已解出坐标/模数）。
type coseKey struct {
	KTY  int // 1=OKP 2=EC2 3=RSA
	CRV  string
	X, Y []byte
	N, E []byte
}

type passkeyJSON struct {
	Cred struct {
		CredID     string          `json:"cred_id"`
		Cred       json.RawMessage `json:"cred"`
		Counter    uint32          `json:"counter"`
		Transports []string        `json:"transports"`
	} `json:"cred"`
}

// parseStoredPasskey 解析存储 JSON（Rust 或本实现写入的格式）。
func parseStoredPasskey(raw string) (storedPasskey, error) {
	var pj passkeyJSON
	if err := json.Unmarshal([]byte(raw), &pj); err != nil {
		return storedPasskey{}, internalErr(fmt.Sprintf("安全密钥数据损坏：%v", err))
	}
	credID, err := b64uDecode(pj.Cred.CredID)
	if err != nil || len(credID) < 8 {
		return storedPasskey{}, internalErr("安全密钥数据损坏：cred_id 无效")
	}
	var credWrap struct {
		Type_ json.RawMessage `json:"type_"`
		Key   json.RawMessage `json:"key"`
	}
	if err := json.Unmarshal(pj.Cred.Cred, &credWrap); err != nil {
		return storedPasskey{}, internalErr(fmt.Sprintf("安全密钥数据损坏：%v", err))
	}
	alg := ""
	var algNum int
	if err := json.Unmarshal(credWrap.Type_, &alg); err != nil {
		if err2 := json.Unmarshal(credWrap.Type_, &algNum); err2 == nil {
			alg = coseAlgName(algNum)
		}
	}
	key, err := parseCoseKeyJSON(credWrap.Key)
	if err != nil {
		return storedPasskey{}, err
	}
	var rawMap map[string]any
	_ = json.Unmarshal([]byte(raw), &rawMap)
	return storedPasskey{
		CredID: credID, Alg: alg, Key: key,
		Counter: pj.Cred.Counter, Transports: pj.Cred.Transports, Raw: rawMap,
	}, nil
}

func coseAlgName(n int) string {
	switch n {
	case -7:
		return "ES256"
	case -35:
		return "ES384"
	case -36:
		return "ES521"
	case -8:
		return "EDDSA"
	case -257:
		return "RS256"
	case -258:
		return "RS384"
	case -259:
		return "RS512"
	}
	return fmt.Sprintf("%d", n)
}

// parseCoseKeyJSON 解析 {"EC_EC2":{curve,x,y}} / {"EC_OKP":{curve,x}} / {"RSA":{n,e}}。
func parseCoseKeyJSON(raw json.RawMessage) (coseKey, error) {
	var wrapper map[string]json.RawMessage
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return coseKey{}, internalErr(fmt.Sprintf("安全密钥数据损坏：%v", err))
	}
	for name, body := range wrapper {
		switch name {
		case "EC_EC2":
			var k struct {
				Curve string `json:"curve"`
				X     string `json:"x"`
				Y     string `json:"y"`
			}
			if err := json.Unmarshal(body, &k); err != nil {
				return coseKey{}, internalErr(fmt.Sprintf("安全密钥数据损坏：%v", err))
			}
			x, err1 := b64uDecode(k.X)
			y, err2 := b64uDecode(k.Y)
			if err1 != nil || err2 != nil {
				return coseKey{}, internalErr("安全密钥数据损坏：坐标无效")
			}
			return coseKey{KTY: 2, CRV: k.Curve, X: x, Y: y}, nil
		case "EC_OKP":
			var k struct {
				Curve string `json:"curve"`
				X     string `json:"x"`
			}
			if err := json.Unmarshal(body, &k); err != nil {
				return coseKey{}, internalErr(fmt.Sprintf("安全密钥数据损坏：%v", err))
			}
			x, err := b64uDecode(k.X)
			if err != nil {
				return coseKey{}, internalErr("安全密钥数据损坏：坐标无效")
			}
			return coseKey{KTY: 1, CRV: k.Curve, X: x}, nil
		case "RSA":
			var k struct {
				N string `json:"n"`
				E []byte `json:"e"`
			}
			if err := json.Unmarshal(body, &k); err != nil {
				return coseKey{}, internalErr(fmt.Sprintf("安全密钥数据损坏：%v", err))
			}
			n, err := b64uDecode(k.N)
			if err != nil {
				return coseKey{}, internalErr("安全密钥数据损坏：模数无效")
			}
			return coseKey{KTY: 3, N: n, E: k.E}, nil
		}
	}
	return coseKey{}, internalErr("安全密钥数据损坏：未知密钥类型")
}

// loadPasskeys 读取全部已注册凭据（按注册时间排序）；损坏行记日志并跳过。
func (a *AdminHandlers) loadPasskeys() ([]storedPasskey, error) {
	rows, err := a.DB.Query("SELECT passkey FROM webauthn_credentials ORDER BY created_at, credential_id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []storedPasskey
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		pk, err := parseStoredPasskey(raw)
		if err != nil {
			// 与 Rust 不同：单行损坏不整体 500（跳过该行，其余可用）
			continue
		}
		out = append(out, pk)
	}
	return out, nil
}

// ---------- CBOR（解析 attestationObject / COSE key 所需子集） ----------

// cborDecode 解析 definite-length CBOR 子集：int /负int / bytes / text / array / map / bool / null。
func cborDecode(data []byte) (any, []byte, error) {
	if len(data) == 0 {
		return nil, nil, fmt.Errorf("cbor: 空数据")
	}
	return cborValue(data)
}

func cborValue(data []byte) (any, []byte, error) {
	if len(data) == 0 {
		return nil, nil, fmt.Errorf("cbor: 数据截断")
	}
	ib := data[0]
	major := ib >> 5
	ai := ib & 0x1f
	rest := data[1:]
	var uintVal uint64
	var err error
	isIndefinite := ai == 31
	if isIndefinite {
		return nil, nil, fmt.Errorf("cbor: 不支持不定长编码")
	}
	uintVal, rest, err = cborReadUint(ai, rest)
	if err != nil {
		return nil, nil, err
	}
	switch major {
	case 0: // unsigned int
		return uintVal, rest, nil
	case 1: // negative int
		if uintVal > uint64(^uint64(0)>>1) { // > MaxInt64
			return nil, nil, fmt.Errorf("cbor: 负整数溢出")
		}
		return -(int64(uintVal) + 1), rest, nil
	case 2: // byte string
		if uintVal > uint64(len(rest)) {
			return nil, nil, fmt.Errorf("cbor: 字节串越界")
		}
		b := make([]byte, uintVal)
		copy(b, rest[:uintVal])
		return b, rest[uintVal:], nil
	case 3: // text string
		if uintVal > uint64(len(rest)) {
			return nil, nil, fmt.Errorf("cbor: 文本串越界")
		}
		return string(rest[:uintVal]), rest[uintVal:], nil
	case 4: // array
		out := make([]any, 0, min64(uintVal, 64))
		for i := uint64(0); i < uintVal; i++ {
			var v any
			v, rest, err = cborValue(rest)
			if err != nil {
				return nil, nil, err
			}
			out = append(out, v)
		}
		return out, rest, nil
	case 5: // map
		out := make(map[any]any, min64(uintVal, 64))
		for i := uint64(0); i < uintVal; i++ {
			var k any
			k, rest, err = cborValue(rest)
			if err != nil {
				return nil, nil, err
			}
			var v any
			v, rest, err = cborValue(rest)
			if err != nil {
				return nil, nil, err
			}
			out[k] = v
		}
		return out, rest, nil
	case 6: // tag（本应用不应出现）
		return nil, nil, fmt.Errorf("cbor: 不支持 tag")
	case 7: // simple / float
		switch ai {
		case 20:
			return false, rest, nil
		case 21:
			return true, rest, nil
		case 22, 23:
			return nil, rest, nil
		case 25:
			if len(rest) < 2 {
				return nil, nil, fmt.Errorf("cbor: float 截断")
			}
			return float64FromFloat16(binary.BigEndian.Uint16(rest[:2])), rest[2:], nil
		case 26:
			if len(rest) < 4 {
				return nil, nil, fmt.Errorf("cbor: float 截断")
			}
			return float64(math.Float32frombits(binary.BigEndian.Uint32(rest[:4]))), rest[4:], nil
		case 27:
			if len(rest) < 8 {
				return nil, nil, fmt.Errorf("cbor: float 截断")
			}
			return math.Float64frombits(binary.BigEndian.Uint64(rest[:8])), rest[8:], nil
		default:
			return nil, nil, fmt.Errorf("cbor: 不支持的 simple 值 %d", ai)
		}
	default:
		return nil, nil, fmt.Errorf("cbor: 未知 major type %d", major)
	}
}

func cborReadUint(ai byte, rest []byte) (uint64, []byte, error) {
	switch ai {
	case 24:
		if len(rest) < 1 {
			return 0, nil, fmt.Errorf("cbor: 截断")
		}
		return uint64(rest[0]), rest[1:], nil
	case 25:
		if len(rest) < 2 {
			return 0, nil, fmt.Errorf("cbor: 截断")
		}
		return uint64(binary.BigEndian.Uint16(rest[:2])), rest[2:], nil
	case 26:
		if len(rest) < 4 {
			return 0, nil, fmt.Errorf("cbor: 截断")
		}
		return uint64(binary.BigEndian.Uint32(rest[:4])), rest[4:], nil
	case 27:
		if len(rest) < 8 {
			return 0, nil, fmt.Errorf("cbor: 截断")
		}
		return binary.BigEndian.Uint64(rest[:8]), rest[8:], nil
	default:
		if ai < 24 {
			return uint64(ai), rest, nil
		}
		return 0, nil, fmt.Errorf("cbor: 不支持的 additional info %d", ai)
	}
}

func min64(a, b uint64) uint64 {
	if a < b {
		return a
	}
	return b
}

// float64FromFloat16 IEEE754 binary16 → float64。
func float64FromFloat16(h uint16) float64 {
	sign := float64(1)
	if h&0x8000 != 0 {
		sign = -1
	}
	exp := int(h>>10) & 0x1f
	frac := uint32(h & 0x3ff)
	if exp == 0 {
		return sign * math.Ldexp(float64(frac), -24)
	}
	if exp == 31 {
		if frac == 0 {
			return sign * math.Inf(1)
		}
		return math.NaN()
	}
	return sign * math.Ldexp(float64(frac|0x400), exp-25)
}

// ---------- authData / clientData ----------

// authDataInfo 解析后的 authenticatorData。
type authDataInfo struct {
	RPHash    []byte
	Flags     byte
	SignCount uint32
	CredID    []byte // 注册（AT）时有值
	COSERaw   []byte // 注册（AT）时 COSE 公钥 CBOR
}

const (
	flagUP = 0x01 // user present
	flagUV = 0x04 // user verified
	flagAT = 0x40 // attested credential data included
	flagED = 0x80 // extension data included
)

// parseAuthData 解析 authenticatorData（WebAuthn 规范布局）。
func parseAuthData(b []byte) (authDataInfo, error) {
	if len(b) < 37 {
		return authDataInfo{}, fmt.Errorf("authenticatorData 过短")
	}
	info := authDataInfo{
		RPHash:    b[0:32],
		Flags:     b[32],
		SignCount: binary.BigEndian.Uint32(b[33:37]),
	}
	if info.Flags&flagAT != 0 {
		if len(b) < 55 {
			return authDataInfo{}, fmt.Errorf("authenticatorData 缺少凭据数据")
		}
		credLen := int(binary.BigEndian.Uint16(b[53:55]))
		if len(b) < 55+credLen || credLen == 0 {
			return authDataInfo{}, fmt.Errorf("authenticatorData 凭据 id 长度无效")
		}
		info.CredID = b[55 : 55+credLen]
		info.COSERaw = b[55+credLen:]
	}
	return info, nil
}

// clientData 浏览器 clientDataJSON。
type clientData struct {
	Type      string `json:"type"`
	Challenge string `json:"challenge"`
	Origin    string `json:"origin"`
}

// verifyClientData 校验 clientDataJSON（type / challenge / origin）。
func verifyClientData(raw []byte, expectType string, challenge []byte, expectOrigin string) error {
	var cd clientData
	if err := json.Unmarshal(raw, &cd); err != nil {
		return fmt.Errorf("clientDataJSON 解析失败")
	}
	if cd.Type != expectType {
		return fmt.Errorf("clientData type 不匹配（期望 %s）", expectType)
	}
	got, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(cd.Challenge))
	if err != nil || !bytesEqual(got, challenge) {
		return fmt.Errorf("challenge 不匹配")
	}
	if cd.Origin != expectOrigin {
		return fmt.Errorf("origin 不匹配（期望 %s）", expectOrigin)
	}
	return nil
}

func bytesEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// ---------- COSE 公钥（CBOR） ----------

// cborInt 取 CBOR 整数（uint64 / int64 均可）。
func cborInt(v any) (int64, bool) {
	switch n := v.(type) {
	case uint64:
		if n > uint64(^uint64(0)>>1) {
			return 0, false
		}
		return int64(n), true
	case int64:
		return n, true
	}
	return 0, false
}

// parseCoseKeyCBOR 从注册 authData 尾部解析 COSE 公钥。
func parseCoseKeyCBOR(data []byte) (coseKey, string, error) {
	v, _, err := cborDecode(data)
	if err != nil {
		return coseKey{}, "", fmt.Errorf("COSE 公钥解析失败：%v", err)
	}
	m, ok := v.(map[any]any)
	if !ok {
		return coseKey{}, "", fmt.Errorf("COSE 公钥格式错误")
	}
	kty, ok1 := cborInt(m[uint64(1)])
	if !ok1 {
		return coseKey{}, "", fmt.Errorf("COSE 公钥缺少 kty")
	}
	alg, algOK := cborInt(m[uint64(3)])
	switch kty {
	case 2: // EC2
		crv, okc := cborInt(m[int64(-1)])
		x, okx := m[int64(-2)].([]byte)
		y, oky := m[int64(-3)].([]byte)
		if !okc || !okx || !oky {
			return coseKey{}, "", fmt.Errorf("COSE EC2 字段缺失")
		}
		var curveName string
		switch crv {
		case 1:
			curveName = "SECP256R1"
		case 2:
			curveName = "SECP384R1"
		case 3:
			curveName = "SECP521R1"
		default:
			return coseKey{}, "", fmt.Errorf("不支持的曲线 %d", crv)
		}
		if !algOK {
			return coseKey{}, "", fmt.Errorf("COSE 公钥缺少 alg")
		}
		return coseKey{KTY: 2, CRV: curveName, X: x, Y: y}, coseAlgName(int(alg)), nil
	case 1: // OKP
		crv, okc := cborInt(m[int64(-1)])
		x, okx := m[int64(-2)].([]byte)
		if !okc || !okx {
			return coseKey{}, "", fmt.Errorf("COSE OKP 字段缺失")
		}
		if crv != 6 {
			return coseKey{}, "", fmt.Errorf("不支持的 OKP 曲线 %d", crv)
		}
		if !algOK {
			return coseKey{}, "", fmt.Errorf("COSE 公钥缺少 alg")
		}
		return coseKey{KTY: 1, CRV: "ED25519", X: x}, coseAlgName(int(alg)), nil
	case 3: // RSA
		n, okn := m[int64(-1)].([]byte)
		e, oke := m[int64(-2)].([]byte)
		if !okn || !oke {
			return coseKey{}, "", fmt.Errorf("COSE RSA 字段缺失")
		}
		if !algOK {
			return coseKey{}, "", fmt.Errorf("COSE 公钥缺少 alg")
		}
		return coseKey{KTY: 3, N: n, E: e}, coseAlgName(int(alg)), nil
	default:
		return coseKey{}, "", fmt.Errorf("不支持的 COSE kty %d", kty)
	}
}

// ---------- 签名验证 ----------

// verifyAssertionSig 校验断言签名：sig over authenticatorData || sha256(clientDataJSON)。
func verifyAssertionSig(pk storedPasskey, authData, clientDataHash, sig []byte) error {
	msg := append(append([]byte{}, authData...), clientDataHash...)
	switch pk.Alg {
	case "ES256", "ES384", "ES521":
		var pub *ecdsa.PublicKey
		var digest []byte
		switch pk.Alg {
		case "ES256":
			p, err := pk.Key.ecdsaPublic(elliptic.P256())
			if err != nil {
				return err
			}
			pub = p
			h := sha256.Sum256(msg)
			digest = h[:]
		case "ES384":
			p, err := pk.Key.ecdsaPublic(elliptic.P384())
			if err != nil {
				return err
			}
			pub = p
			h := sha512.Sum384(msg)
			digest = h[:]
		default:
			p, err := pk.Key.ecdsaPublic(elliptic.P521())
			if err != nil {
				return err
			}
			pub = p
			h := sha512.Sum512(msg)
			digest = h[:]
		}
		if !ecdsa.VerifyASN1(pub, digest, sig) {
			return fmt.Errorf("ECDSA 签名无效")
		}
		return nil
	case "EDDSA":
		if pk.Key.KTY != 1 || len(pk.Key.X) != ed25519.PublicKeySize {
			return fmt.Errorf("Ed25519 公钥无效")
		}
		if !ed25519.Verify(ed25519.PublicKey(pk.Key.X), msg, sig) {
			return fmt.Errorf("EdDSA 签名无效")
		}
		return nil
	case "RS256":
		pub, err := pk.Key.rsaPublic()
		if err != nil {
			return err
		}
		h := sha256.Sum256(msg)
		if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, h[:], sig); err != nil {
			return fmt.Errorf("RSA 签名无效")
		}
		return nil
	default:
		return fmt.Errorf("不支持的签名算法 %s", pk.Alg)
	}
}

// ecdsaPublic 组装 *ecdsa.PublicKey（校验点在曲线上）。
func (k coseKey) ecdsaPublic(curve elliptic.Curve) (*ecdsa.PublicKey, error) {
	if k.KTY != 2 {
		return nil, fmt.Errorf("不是 EC2 密钥")
	}
	x := new(big.Int).SetBytes(k.X)
	y := new(big.Int).SetBytes(k.Y)
	if !curve.IsOnCurve(x, y) {
		return nil, fmt.Errorf("公钥点不在曲线上")
	}
	return &ecdsa.PublicKey{Curve: curve, X: x, Y: y}, nil
}

// rsaPublic 组装 *rsa.PublicKey。
func (k coseKey) rsaPublic() (*rsa.PublicKey, error) {
	if k.KTY != 3 || len(k.E) == 0 {
		return nil, fmt.Errorf("不是 RSA 密钥")
	}
	n := new(big.Int).SetBytes(k.N)
	e := new(big.Int).SetBytes(k.E)
	if n.Sign() <= 0 || e.Sign() <= 0 || e.BitLen() > 64 {
		return nil, fmt.Errorf("RSA 参数无效")
	}
	return &rsa.PublicKey{N: n, E: int(e.Int64())}, nil
}

// ---------- 存储序列化（Rust Passkey JSON 兼容子集） ----------

// marshalStored 写回 webauthn_credentials.passkey。
func (pk storedPasskey) marshalStored() (string, error) {
	var keyObj map[string]any
	switch pk.Key.KTY {
	case 2:
		keyObj = map[string]any{"EC_EC2": map[string]any{
			"curve": pk.Key.CRV,
			"x":     b64uEncode(pk.Key.X),
			"y":     b64uEncode(pk.Key.Y),
		}}
	case 1:
		keyObj = map[string]any{"EC_OKP": map[string]any{
			"curve": pk.Key.CRV,
			"x":     b64uEncode(pk.Key.X),
		}}
	default:
		keyObj = map[string]any{"RSA": map[string]any{
			"n": b64uEncode(pk.Key.N),
			"e": pk.Key.E,
		}}
	}
	cred := map[string]any{
		"cred_id": b64uEncode(pk.CredID),
		"cred": map[string]any{
			"type_": pk.Alg,
			"key":   keyObj,
		},
		"counter": pk.Counter,
	}
	if pk.Transports != nil {
		cred["transports"] = pk.Transports
	} else {
		cred["transports"] = nil
	}
	out := map[string]any{"cred": cred}
	raw, err := json.Marshal(out)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// ---------- 管理端端点 ----------

// consumeChallenge 取出并删除一次性挑战（不存在/过期 → 400）。
func (a *AdminHandlers) consumeChallenge(id, wantKind string) (*passkeyChallenge, error) {
	key := strings.TrimSpace(id)
	a.Challenges.mu.Lock()
	defer a.Challenges.mu.Unlock()
	now := time.Now()
	a.Challenges.sweepLocked(now)
	entry, ok := a.Challenges.m[key]
	if !ok || entry.kind != wantKind {
		if wantKind == "register" {
			return nil, badReq("注册已过期或不存在，请重新发起")
		}
		return nil, badReq("登录已过期或不存在，请重新发起")
	}
	delete(a.Challenges.m, key)
	return entry, nil
}

// putChallenge 存入挑战（先 sweep）。
func (a *AdminHandlers) putChallenge(id string, ch *passkeyChallenge) {
	a.Challenges.mu.Lock()
	defer a.Challenges.mu.Unlock()
	a.Challenges.sweepLocked(time.Now())
	a.Challenges.m[id] = ch
}

// newChallengeID 18 随机字节的 b64u（与 Rust new_challenge_id 一致）。
func newChallengeID() (string, error) {
	buf := make([]byte, 18)
	if _, err := rand.Read(buf); err != nil {
		return "", internalErr(err.Error())
	}
	return b64uEncode(buf), nil
}

// newChallengeBytes 32 字节挑战。
func newChallengeBytes() ([]byte, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, internalErr(err.Error())
	}
	return buf, nil
}

// PasskeyRegisterStart POST /api/admin/passkeys/register/start
func (a *AdminHandlers) PasskeyRegisterStart(w http.ResponseWriter, r *http.Request) {
	rpID, origin, err := a.webauthnSite()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	userID, err := a.adminUniqueID()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	existing, err := a.loadPasskeys()
	if err != nil {
		dbErr(w, err)
		return
	}
	challenge, err := newChallengeBytes()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	challengeID, err := newChallengeID()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	a.putChallenge(challengeID, &passkeyChallenge{
		kind: "register", challenge: challenge, rpID: rpID, origin: origin,
		userID: userID, createdAt: time.Now(),
	})

	exclude := []any{}
	for _, pk := range existing {
		item := map[string]any{"type": "public-key", "id": b64uEncode(pk.CredID)}
		if len(pk.Transports) > 0 {
			item["transports"] = pk.Transports
		}
		exclude = append(exclude, item)
	}
	user := map[string]any{
		"id":          b64uEncode(userID),
		"name":        "admin",
		"displayName": "博客管理员",
	}
	publicKey := map[string]any{
		"rp":        map[string]any{"id": rpID, "name": "博客管理员"},
		"user":      user,
		"challenge": b64uEncode(challenge),
		"pubKeyCredParams": []any{
			map[string]any{"type": "public-key", "alg": -7},
			map[string]any{"type": "public-key", "alg": -8},
			map[string]any{"type": "public-key", "alg": -257},
			map[string]any{"type": "public-key", "alg": -35},
		},
		"timeout": 60000,
		"authenticatorSelection": map[string]any{
			"residentKey":      "preferred",
			"userVerification": "preferred",
		},
		"attestation": "none",
	}
	if len(exclude) > 0 {
		publicKey["excludeCredentials"] = exclude
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": challengeID, "publicKey": publicKey})
}

// registerFinishInput 注册完成请求体。
type registerFinishInput struct {
	ID         string          `json:"id"`
	Credential json.RawMessage `json:"credential"`
	Label      *string         `json:"label"`
}

// credentialJSON 浏览器凭据（二进制字段 b64u）。
type credentialJSON struct {
	ID       string `json:"id"`
	RawID    string `json:"rawId"`
	Type     string `json:"type"`
	Response struct {
		ClientDataJSON    string   `json:"clientDataJSON"`
		AttestationObject string   `json:"attestationObject"`
		Transports        []string `json:"transports"`
		AuthenticatorData string   `json:"authenticatorData"`
		Signature         string   `json:"signature"`
		UserHandle        *string  `json:"userHandle"`
	} `json:"response"`
}

// PasskeyRegisterFinish POST /api/admin/passkeys/register/finish
func (a *AdminHandlers) PasskeyRegisterFinish(w http.ResponseWriter, r *http.Request) {
	rpID, origin, err := a.webauthnSite()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	var input registerFinishInput
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	ch, err := a.consumeChallenge(input.ID, "register")
	if err != nil {
		writeAppErr(w, err)
		return
	}
	_ = rpID
	_ = origin

	var cred credentialJSON
	if err := json.Unmarshal(input.Credential, &cred); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("安全密钥返回的数据格式不对：%v", err))
		return
	}
	fail := func(e error) {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("安全密钥验证未通过：%v（请确认密钥与本站匹配，或重试一次）", e))
	}

	clientDataRaw, err := b64uDecode(cred.Response.ClientDataJSON)
	if err != nil {
		fail(err)
		return
	}
	if err := verifyClientData(clientDataRaw, "webauthn.create", ch.challenge, ch.origin); err != nil {
		fail(err)
		return
	}
	attObjRaw, err := b64uDecode(cred.Response.AttestationObject)
	if err != nil {
		fail(err)
		return
	}
	attObj, _, err := cborDecode(attObjRaw)
	if err != nil {
		fail(fmt.Errorf("attestationObject 解析失败：%v", err))
		return
	}
	attMap, ok := attObj.(map[any]any)
	if !ok {
		fail(fmt.Errorf("attestationObject 格式错误"))
		return
	}
	authDataBytes, ok := attMap["authData"].([]byte)
	if !ok {
		fail(fmt.Errorf("attestationObject 缺少 authData"))
		return
	}
	ad, err := parseAuthData(authDataBytes)
	if err != nil {
		fail(err)
		return
	}
	wantHash := sha256.Sum256([]byte(ch.rpID))
	if !bytesEqual(ad.RPHash, wantHash[:]) {
		fail(fmt.Errorf("rpIdHash 不匹配"))
		return
	}
	if ad.Flags&flagUP == 0 {
		fail(fmt.Errorf("缺少用户在场（UP）标志"))
		return
	}
	if len(ad.CredID) == 0 {
		fail(fmt.Errorf("缺少凭据数据（AT 标志）"))
		return
	}
	rawID, err := b64uDecode(cred.RawID)
	if err != nil {
		fail(err)
		return
	}
	if !bytesEqual(rawID, ad.CredID) {
		fail(fmt.Errorf("凭据 id 与 attestation 不一致"))
		return
	}
	key, alg, err := parseCoseKeyCBOR(ad.COSERaw)
	if err != nil {
		fail(err)
		return
	}
	if cred.Type != "" && cred.Type != "public-key" {
		fail(fmt.Errorf("凭据类型不是 public-key"))
		return
	}

	label := "安全密钥"
	if input.Label != nil {
		if t := strings.TrimSpace(*input.Label); t != "" {
			label = takeRunes(t, 60)
		}
	}
	pk := storedPasskey{
		CredID: ad.CredID, Alg: alg, Key: key,
		Counter: ad.SignCount, Transports: normalizeTransports(cred.Response.Transports),
	}
	passkeyJSONStr, err := pk.marshalStored()
	if err != nil {
		serverErr(w, err)
		return
	}
	credIDStr := b64uEncode(ad.CredID)
	res, err := a.DB.Exec("INSERT INTO webauthn_credentials (credential_id, label, passkey) VALUES (?, ?, ?) ON CONFLICT(credential_id) DO NOTHING",
		credIDStr, label, passkeyJSONStr)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusConflict, "这枚安全密钥已经注册过了")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": credIDStr, "label": label})
}

// normalizeTransports 过滤为规范值（保留未知值原样，交由浏览器忽略）。
func normalizeTransports(in []string) []string {
	if in == nil {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, t := range in {
		t = strings.ToLower(strings.TrimSpace(t))
		if t != "" {
			out = append(out, t)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// PasskeyLoginStart POST /api/admin/passkeys/login/start（公开）
func (a *AdminHandlers) PasskeyLoginStart(w http.ResponseWriter, r *http.Request) {
	rpID, _, err := a.webauthnSite()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	keys, err := a.loadPasskeys()
	if err != nil {
		dbErr(w, err)
		return
	}
	if len(keys) == 0 {
		writeErr(w, http.StatusBadRequest, "还没有注册安全密钥：请先用密码登录，在「设置 → 安全密钥」里注册一枚")
		return
	}
	challenge, err := newChallengeBytes()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	challengeID, err := newChallengeID()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	_, origin, err := a.webauthnSite()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	a.putChallenge(challengeID, &passkeyChallenge{
		kind: "login", challenge: challenge, rpID: rpID, origin: origin, createdAt: time.Now(),
	})
	allow := []any{}
	for _, pk := range keys {
		item := map[string]any{"type": "public-key", "id": b64uEncode(pk.CredID)}
		if len(pk.Transports) > 0 {
			item["transports"] = pk.Transports
		}
		allow = append(allow, item)
	}
	publicKey := map[string]any{
		"challenge":        b64uEncode(challenge),
		"timeout":          60000,
		"rpId":             rpID,
		"allowCredentials": allow,
		"userVerification": "preferred",
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": challengeID, "publicKey": publicKey})
}

// PasskeyLoginFinish POST /api/admin/passkeys/login/finish（公开；签发与密码登录同一会话）
func (a *AdminHandlers) PasskeyLoginFinish(w http.ResponseWriter, r *http.Request) {
	if a.Limiter.IsLimited() {
		writeErr(w, http.StatusTooManyRequests, "尝试过于频繁，请稍后再试")
		return
	}
	_, origin, err := a.webauthnSite()
	if err != nil {
		writeAppErr(w, err)
		return
	}
	var input struct {
		ID         string          `json:"id"`
		Credential json.RawMessage `json:"credential"`
	}
	if err := decodeJSON(r, &input); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	ch, err := a.consumeChallenge(input.ID, "login")
	if err != nil {
		writeAppErr(w, err)
		return
	}
	_ = origin

	var cred credentialJSON
	if err := json.Unmarshal(input.Credential, &cred); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("安全密钥返回的数据格式不对：%v", err))
		return
	}
	fail := func(e error) {
		a.Limiter.RecordFailure()
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("安全密钥验证未通过：%v（请重试一次）", e))
	}

	clientDataRaw, err := b64uDecode(cred.Response.ClientDataJSON)
	if err != nil {
		fail(err)
		return
	}
	if err := verifyClientData(clientDataRaw, "webauthn.get", ch.challenge, ch.origin); err != nil {
		fail(err)
		return
	}
	authDataRaw, err := b64uDecode(cred.Response.AuthenticatorData)
	if err != nil {
		fail(err)
		return
	}
	ad, err := parseAuthData(authDataRaw)
	if err != nil {
		fail(err)
		return
	}
	wantHash := sha256.Sum256([]byte(ch.rpID))
	if !bytesEqual(ad.RPHash, wantHash[:]) {
		fail(fmt.Errorf("rpIdHash 不匹配"))
		return
	}
	if ad.Flags&flagUP == 0 {
		fail(fmt.Errorf("缺少用户在场（UP）标志"))
		return
	}
	rawID, err := b64uDecode(cred.RawID)
	if err != nil {
		fail(err)
		return
	}
	credIDStr := b64uEncode(rawID)
	var passkeyRaw, labelText string
	err = a.DB.QueryRow("SELECT passkey, label FROM webauthn_credentials WHERE credential_id = ?", credIDStr).
		Scan(&passkeyRaw, &labelText)
	if err != nil {
		fail(fmt.Errorf("凭据不存在"))
		return
	}
	pk, err := parseStoredPasskey(passkeyRaw)
	if err != nil {
		fail(fmt.Errorf("凭据数据损坏"))
		return
	}
	if !bytesEqual(pk.CredID, rawID) {
		fail(fmt.Errorf("凭据 id 不匹配"))
		return
	}
	sig, err := b64uDecode(cred.Response.Signature)
	if err != nil {
		fail(err)
		return
	}
	clientDataHash := sha256.Sum256(clientDataRaw)
	if err := verifyAssertionSig(pk, authDataRaw, clientDataHash[:], sig); err != nil {
		fail(err)
		return
	}
	// 计数器前进时回写（Rust update_credential：仅当更大）
	if ad.SignCount > pk.Counter {
		if pk.Raw != nil {
			if credMap, ok := pk.Raw["cred"].(map[string]any); ok {
				credMap["counter"] = ad.SignCount
				if updated, err := json.Marshal(pk.Raw); err == nil {
					_, _ = a.DB.Exec("UPDATE webauthn_credentials SET passkey = ? WHERE credential_id = ?", string(updated), credIDStr)
				}
			}
		}
	}

	a.Limiter.Reset()
	// 签发与密码登录完全一致的会话 Cookie
	if err := a.issueSession(w); err != nil {
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// issueSession 生成会话 token、落库并写 Set-Cookie。
func (a *AdminHandlers) issueSession(w http.ResponseWriter) error {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return internalErr(err.Error())
	}
	token := hex.EncodeToString(buf)
	if _, err := a.DB.Exec("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))", token); err != nil {
		return err
	}
	a.DB.Exec("DELETE FROM sessions WHERE expires_at <= datetime('now')")
	w.Header().Set("Set-Cookie", a.sessionCookie(token))
	return nil
}
