package crypto

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
)

// Purpose 为 HMAC 划分用途域：同一个 SESSION_SECRET 派生出互不相通的子密钥，
// 一种用途的签名不能挪作他用。
type Purpose string

const (
	PurposeAdminSession  Purpose = "admin-session"
	PurposeBuyerSession  Purpose = "buyer-session"
	PurposeAdminCSRF     Purpose = "admin-csrf"
	PurposeBuyerCSRF     Purpose = "buyer-csrf"
	PurposeChallengeCode Purpose = "buyer-challenge-code"
	PurposeCheckoutKey   Purpose = "checkout-idempotency-key"
	PurposeCardContent   Purpose = "card-content-hash"
	PurposeRateLimitKey  Purpose = "rate-limit-key"
)

const minSignerSecret = 32

// Signer 基于 SESSION_SECRET 提供带用途域的 HMAC-SHA256。
// 它只用于鉴别与去重，不用于加密；数据加密由 Keyring 负责，两者密钥完全分离。
type Signer struct {
	secret []byte
}

// NewSigner 创建签名器；secret 至少 32 字节。
func NewSigner(secret []byte) (*Signer, error) {
	if len(secret) < minSignerSecret {
		return nil, fmt.Errorf("签名密钥至少需要 %d 字节", minSignerSecret)
	}
	return &Signer{secret: append([]byte(nil), secret...)}, nil
}

func (s *Signer) mac(purpose Purpose, message string) []byte {
	key, err := hkdf.Key(sha256.New, s.secret, nil, "liteshop/v1/hmac/"+string(purpose), 32)
	if err != nil {
		panic(err) // 仅在输出长度非法时发生
	}
	h := hmac.New(sha256.New, key)
	h.Write([]byte(message))
	return h.Sum(nil)
}

// Hash 返回 message 在指定用途下的十六进制 HMAC。
// 用于把会话令牌、幂等键、验证码等凭据转换成可入库的摘要。
func (s *Signer) Hash(purpose Purpose, message string) string {
	return hex.EncodeToString(s.mac(purpose, message))
}

// Verify 以恒定时间校验 Hash 的输出。
func (s *Signer) Verify(purpose Purpose, message, digest string) bool {
	want, err := hex.DecodeString(digest)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(s.mac(purpose, message), want) == 1
}

// CSRFToken 由会话令牌派生：令牌与会话绑定、无需服务端存储，会话失效即作废。
func (s *Signer) CSRFToken(purpose Purpose, sessionToken string) string {
	return base64.RawURLEncoding.EncodeToString(s.mac(purpose, sessionToken))
}

// VerifyCSRF 以恒定时间校验 CSRF 令牌。
func (s *Signer) VerifyCSRF(purpose Purpose, sessionToken, token string) bool {
	if sessionToken == "" || token == "" {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(s.mac(purpose, sessionToken), got) == 1
}

// NewToken 生成 256 位随机令牌（URL 安全的 base64）。
func NewToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// 查单密码字母表去掉了易混淆的 0/O、1/I/L，便于买家手抄。
const readableAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

// NewReadableSecret 生成 length 位易读随机串（每位约 4.95 bit）。
func NewReadableSecret(length int) (string, error) {
	if length <= 0 {
		return "", errors.New("长度必须为正")
	}
	return randomString(readableAlphabet, length)
}

// NewNumericCode 生成 length 位数字验证码。
func NewNumericCode(length int) (string, error) {
	if length <= 0 {
		return "", errors.New("长度必须为正")
	}
	return randomString("0123456789", length)
}

func randomString(alphabet string, length int) (string, error) {
	out := make([]byte, length)
	max := big.NewInt(int64(len(alphabet)))
	for i := range out {
		n, err := rand.Int(rand.Reader, max) // 拒绝采样，无取模偏差
		if err != nil {
			return "", err
		}
		out[i] = alphabet[n.Int64()]
	}
	return string(out), nil
}
