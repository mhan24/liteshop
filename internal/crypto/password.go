// Package crypto 集中全站的密码学原语：密码哈希、字段加密密钥环、会话与 CSRF 签名。
// 它是叶子包，不依赖任何其他内部包。
package crypto

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

// 密码长度限制（按字符计）。上限防止用超长输入消耗哈希算力。
const (
	MinPasswordLength = 12
	MaxPasswordLength = 128
)

// ErrPasswordLength 表示密码长度不在允许范围内。
var ErrPasswordLength = fmt.Errorf("密码长度必须在 %d 到 %d 位之间", MinPasswordLength, MaxPasswordLength)

// argon2Params 采用 OWASP 推荐的 Argon2id 第二档配置（19 MiB、2 轮、单线程）。
// 参数写进哈希串，以后调高成本不影响旧哈希的校验。
type argon2Params struct {
	memoryKiB uint32
	time      uint32
	threads   uint8
}

var defaultArgon2 = argon2Params{memoryKiB: 19 * 1024, time: 2, threads: 1}

const (
	argon2SaltLen = 16
	argon2KeyLen  = 32
	// 校验时接受的成本上限，防止被篡改的哈希串耗尽内存。
	argon2MaxMemoryKiB = 256 * 1024
	argon2MaxTime      = 10
)

// ValidatePassword 检查密码长度。全站（运营、买家）使用同一规则。
func ValidatePassword(password string) error {
	if n := utf8.RuneCountInString(password); n < MinPasswordLength || n > MaxPasswordLength {
		return ErrPasswordLength
	}
	return nil
}

// HashPassword 返回 PHC 格式的 Argon2id 哈希串。
func HashPassword(password string) (string, error) {
	if err := ValidatePassword(password); err != nil {
		return "", err
	}
	return hashSecret(password)
}

// HashSecret 对系统生成的高熵凭据（如查单密码）做 Argon2id 哈希，不做长度校验。
func HashSecret(secret string) (string, error) {
	if secret == "" {
		return "", errors.New("凭据不能为空")
	}
	return hashSecret(secret)
}

func hashSecret(secret string) (string, error) {
	salt := make([]byte, argon2SaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	p := defaultArgon2
	key := argon2.IDKey([]byte(secret), salt, p.time, p.memoryKiB, p.threads, argon2KeyLen)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, p.memoryKiB, p.time, p.threads,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

// dummyHash 用于账号不存在时仍执行一次等价的哈希计算，避免通过响应时间枚举账号。
var dummyHash = func() string {
	h, err := hashSecret("liteshop-timing-equalizer")
	if err != nil {
		panic(err)
	}
	return h
}()

// VerifyPassword 以恒定时间比较密码与哈希。encoded 为空（账号不存在）时
// 仍会完成一次完整计算并返回 false。
func VerifyPassword(encoded, password string) bool {
	exists := encoded != ""
	if !exists {
		encoded = dummyHash
	}
	// 超长输入直接拒绝，但仍走一遍哈希以保持耗时一致。
	tooLong := utf8.RuneCountInString(password) > MaxPasswordLength
	if tooLong {
		password = ""
	}
	p, salt, want, err := parseArgon2(encoded)
	if err != nil {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, p.time, p.memoryKiB, p.threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1 && exists && !tooLong
}

// NeedsRehash 报告哈希是否使用了低于当前配置的成本参数。
func NeedsRehash(encoded string) bool {
	p, _, _, err := parseArgon2(encoded)
	return err != nil || p != defaultArgon2
}

func parseArgon2(encoded string) (argon2Params, []byte, []byte, error) {
	var p argon2Params
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return p, nil, nil, errors.New("不是 argon2id 哈希")
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return p, nil, nil, errors.New("不支持的 argon2 版本")
	}
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &p.memoryKiB, &p.time, &p.threads); err != nil {
		return p, nil, nil, errors.New("argon2 参数无效")
	}
	if p.memoryKiB < 8 || p.memoryKiB > argon2MaxMemoryKiB || p.time < 1 || p.time > argon2MaxTime || p.threads < 1 || p.threads > 8 {
		return p, nil, nil, errors.New("argon2 参数超出允许范围")
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return p, nil, nil, errors.New("argon2 盐无效")
	}
	key, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(key) < 16 {
		return p, nil, nil, errors.New("argon2 摘要无效")
	}
	return p, salt, key, nil
}
