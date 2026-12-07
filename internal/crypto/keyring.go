package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

// Key 是密钥环中的一把 256 位主密钥。
type Key struct {
	ID     string
	Secret []byte
}

// Field 标识一个加密字段。它既参与子密钥派生，也作为 GCM 的附加认证数据，
// 所以一个字段的密文挪到另一个字段（或另一张表）里无法解密。
type Field struct {
	Table  string
	Column string
}

func (f Field) String() string { return f.Table + "." + f.Column }

// 全站加密字段在此登记，避免各处手写表名字符串。
var (
	FieldCardContent       = Field{"cards", "content_enc"}
	FieldDeliveryContent   = Field{"deliveries", "content_enc"}
	FieldSupplementContent = Field{"support_events", "content_enc"}
	FieldReceiptPassword   = Field{"checkout_receipts", "query_password_enc"}
	FieldGatewayToken      = Field{"gateway_credentials", "token_enc"}
	FieldSettingsSecret    = Field{"settings", "data"}
)

const (
	cipherPrefix  = "enc:v2:"
	hkdfInfoField = "liteshop/v1/field/"
)

// ErrDecrypt 是统一的解密失败错误，不区分密钥未知、密文损坏还是字段不匹配。
var ErrDecrypt = errors.New("无法解密：密文损坏、字段不匹配或密钥已不在密钥环中")

// Keyring 用首位密钥加密，用任意在环密钥解密，从而支持不停机轮换：
// 把新密钥放到首位、保留旧密钥，待数据重加密后再移除旧密钥。
type Keyring struct {
	primary string
	keys    map[string][]byte
}

// NewKeyring 创建密钥环；keys[0] 为当前加密密钥。
func NewKeyring(keys []Key) (*Keyring, error) {
	if len(keys) == 0 {
		return nil, errors.New("密钥环不能为空")
	}
	ring := &Keyring{primary: keys[0].ID, keys: make(map[string][]byte, len(keys))}
	for _, k := range keys {
		if k.ID == "" || strings.Contains(k.ID, ":") {
			return nil, fmt.Errorf("密钥编号 %q 无效", k.ID)
		}
		if len(k.Secret) != 32 {
			return nil, fmt.Errorf("密钥 %s 必须是 32 字节", k.ID)
		}
		if _, dup := ring.keys[k.ID]; dup {
			return nil, fmt.Errorf("密钥编号 %s 重复", k.ID)
		}
		ring.keys[k.ID] = append([]byte(nil), k.Secret...)
	}
	return ring, nil
}

func (r *Keyring) aead(keyID string, field Field) (cipher.AEAD, error) {
	master, ok := r.keys[keyID]
	if !ok {
		return nil, ErrDecrypt
	}
	sub, err := hkdf.Key(sha256.New, master, nil, hkdfInfoField+field.String(), 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(sub)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// Encrypt 返回 enc:v2:<密钥编号>:<base64(nonce‖密文)>。
func (r *Keyring) Encrypt(field Field, plaintext string) (string, error) {
	aead, err := r.aead(r.primary, field)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := aead.Seal(nonce, nonce, []byte(plaintext), aad(r.primary, field))
	return cipherPrefix + r.primary + ":" + base64.RawStdEncoding.EncodeToString(sealed), nil
}

// Decrypt 解密 Encrypt 的输出。
func (r *Keyring) Decrypt(field Field, ciphertext string) (string, error) {
	keyID, payload, ok := splitCiphertext(ciphertext)
	if !ok {
		return "", ErrDecrypt
	}
	aead, err := r.aead(keyID, field)
	if err != nil {
		return "", ErrDecrypt
	}
	sealed, err := base64.RawStdEncoding.DecodeString(payload)
	if err != nil || len(sealed) < aead.NonceSize()+aead.Overhead() {
		return "", ErrDecrypt
	}
	nonce, body := sealed[:aead.NonceSize()], sealed[aead.NonceSize():]
	plain, err := aead.Open(nil, nonce, body, aad(keyID, field))
	if err != nil {
		return "", ErrDecrypt
	}
	return string(plain), nil
}

// NeedsRotation 报告密文是否不是用当前首位密钥加密的。
func (r *Keyring) NeedsRotation(ciphertext string) bool {
	keyID, _, ok := splitCiphertext(ciphertext)
	return !ok || keyID != r.primary
}

// IsCiphertext 判断字符串是否具有密文外形（不验证能否解密）。
func IsCiphertext(s string) bool {
	_, _, ok := splitCiphertext(s)
	return ok
}

func splitCiphertext(s string) (keyID, payload string, ok bool) {
	rest, found := strings.CutPrefix(s, cipherPrefix)
	if !found {
		return "", "", false
	}
	keyID, payload, found = strings.Cut(rest, ":")
	return keyID, payload, found && keyID != "" && payload != ""
}

// aad 把密钥编号与字段都绑定进认证数据：篡改前缀里的编号同样会导致解密失败。
func aad(keyID string, field Field) []byte {
	return []byte(cipherPrefix + keyID + ":" + field.String())
}
