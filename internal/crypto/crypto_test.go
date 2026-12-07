package crypto

import (
	"bytes"
	"strings"
	"testing"
)

func key(id string, fill byte) Key { return Key{ID: id, Secret: bytes.Repeat([]byte{fill}, 32)} }

func mustRing(t *testing.T, keys ...Key) *Keyring {
	t.Helper()
	ring, err := NewKeyring(keys)
	if err != nil {
		t.Fatal(err)
	}
	return ring
}

func TestPasswordHashAndVerify(t *testing.T) {
	hash, err := HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$m=19456,t=2,p=1$") {
		t.Fatalf("哈希格式不符: %s", hash)
	}
	if !VerifyPassword(hash, "correct horse battery") {
		t.Error("正确密码应通过")
	}
	if VerifyPassword(hash, "correct horse batterz") {
		t.Error("错误密码应被拒绝")
	}
	other, _ := HashPassword("correct horse battery")
	if other == hash {
		t.Error("相同密码的两次哈希应使用不同的盐")
	}
	if NeedsRehash(hash) {
		t.Error("当前参数的哈希不需要重算")
	}
	if !NeedsRehash("$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHQ$" + strings.Repeat("A", 43)) {
		t.Error("低成本参数的哈希应提示重算")
	}
}

func TestPasswordLengthLimits(t *testing.T) {
	for _, pw := range []string{"", "short", strings.Repeat("a", 11), strings.Repeat("a", 129)} {
		if _, err := HashPassword(pw); err == nil {
			t.Errorf("长度 %d 的密码应被拒绝", len(pw))
		}
	}
	// 按字符而非字节计数：12 个汉字是合法密码。
	if _, err := HashPassword(strings.Repeat("密", 12)); err != nil {
		t.Errorf("12 个汉字应当有效: %v", err)
	}
	if _, err := HashPassword(strings.Repeat("a", 128)); err != nil {
		t.Errorf("128 位密码应当有效: %v", err)
	}
}

func TestVerifyPasswordRejectsUnknownAccountAndGarbage(t *testing.T) {
	if VerifyPassword("", "liteshop-timing-equalizer") {
		t.Error("账号不存在时即使密码等于占位值也必须拒绝")
	}
	hash, _ := HashPassword("correct horse battery")
	if VerifyPassword(hash, strings.Repeat("a", 200)) {
		t.Error("超长输入应被拒绝")
	}
	for _, bad := range []string{"plain", "$argon2i$v=19$m=1,t=1,p=1$a$b", "$argon2id$v=19$m=99999999,t=2,p=1$c2FsdHNhbHQ$" + strings.Repeat("A", 43), "scrypt:1:2:3:x:y"} {
		if VerifyPassword(bad, "correct horse battery") {
			t.Errorf("损坏的哈希 %q 不应通过", bad)
		}
	}
}

func TestKeyringRoundTrip(t *testing.T) {
	ring := mustRing(t, key("k1", 1))
	for _, plain := range []string{"", "CARD-1234-ABCD", "多行\n卡密 🔑"} {
		enc, err := ring.Encrypt(FieldCardContent, plain)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(enc, "enc:v2:k1:") || strings.Contains(enc, "CARD-1234") {
			t.Fatalf("密文格式不符: %s", enc)
		}
		got, err := ring.Decrypt(FieldCardContent, enc)
		if err != nil || got != plain {
			t.Fatalf("往返失败: %q %v", got, err)
		}
	}
	a, _ := ring.Encrypt(FieldCardContent, "same")
	b, _ := ring.Encrypt(FieldCardContent, "same")
	if a == b {
		t.Error("相同明文的两次加密应使用不同随机数")
	}
}

func TestKeyringBindsCiphertextToField(t *testing.T) {
	ring := mustRing(t, key("k1", 1))
	enc, _ := ring.Encrypt(FieldCardContent, "secret")
	if _, err := ring.Decrypt(FieldDeliveryContent, enc); err == nil {
		t.Error("密文挪到另一个字段后不应能解密")
	}
	if _, err := ring.Decrypt(Field{"cards", "other"}, enc); err == nil {
		t.Error("同表不同列也不应能解密")
	}
}

func TestKeyringRotation(t *testing.T) {
	old := mustRing(t, key("k1", 1))
	enc, _ := old.Encrypt(FieldGatewayToken, "token")

	rotated := mustRing(t, key("k2", 2), key("k1", 1))
	got, err := rotated.Decrypt(FieldGatewayToken, enc)
	if err != nil || got != "token" {
		t.Fatalf("轮换后应仍能解密旧密文: %v", err)
	}
	if !rotated.NeedsRotation(enc) {
		t.Error("旧密钥加密的密文应标记为待轮换")
	}
	fresh, _ := rotated.Encrypt(FieldGatewayToken, "token")
	if !strings.HasPrefix(fresh, "enc:v2:k2:") || rotated.NeedsRotation(fresh) {
		t.Errorf("新密文应使用首位密钥: %s", fresh)
	}

	retired := mustRing(t, key("k2", 2))
	if _, err := retired.Decrypt(FieldGatewayToken, enc); err == nil {
		t.Error("旧密钥移出密钥环后不应能解密")
	}
	// 同编号不同密钥：解密必须失败而不是返回乱码。
	wrong := mustRing(t, key("k1", 9))
	if _, err := wrong.Decrypt(FieldGatewayToken, enc); err == nil {
		t.Error("密钥内容不符时应解密失败")
	}
}

func TestKeyringRejectsTampering(t *testing.T) {
	ring := mustRing(t, key("k1", 1), key("k2", 2))
	enc, _ := ring.Encrypt(FieldCardContent, "secret")
	flipped := enc[:len(enc)-2] + "AA"
	relabelled := strings.Replace(enc, "enc:v2:k1:", "enc:v2:k2:", 1)
	for _, bad := range []string{flipped, relabelled, "", "secret", "enc:v1:k1:abc", "enc:v2:k1:", "enc:v2::abc", "enc:v2:k1:!!!", "enc:v2:k1:AAAA"} {
		if _, err := ring.Decrypt(FieldCardContent, bad); err == nil {
			t.Errorf("%q 应解密失败", bad)
		}
	}
	if IsCiphertext("plain-token") || !IsCiphertext(enc) {
		t.Error("IsCiphertext 判断有误")
	}
}

func TestNewKeyringValidation(t *testing.T) {
	cases := [][]Key{nil, {{ID: "k1", Secret: []byte("short")}}, {key("", 1)}, {key("a:b", 1)}, {key("k1", 1), key("k1", 2)}}
	for _, keys := range cases {
		if _, err := NewKeyring(keys); err == nil {
			t.Errorf("%v 应被拒绝", keys)
		}
	}
}

func TestSignerPurposesAreIsolated(t *testing.T) {
	signer, err := NewSigner(bytes.Repeat([]byte("s"), 32))
	if err != nil {
		t.Fatal(err)
	}
	digest := signer.Hash(PurposeAdminSession, "token")
	if len(digest) != 64 || !signer.Verify(PurposeAdminSession, "token", digest) {
		t.Fatal("同用途应通过校验")
	}
	if signer.Verify(PurposeBuyerSession, "token", digest) || signer.Verify(PurposeAdminSession, "token2", digest) || signer.Verify(PurposeAdminSession, "token", "zz") {
		t.Error("跨用途、不同消息或损坏的摘要都应被拒绝")
	}
	other, _ := NewSigner(bytes.Repeat([]byte("t"), 32))
	if other.Hash(PurposeAdminSession, "token") == digest {
		t.Error("不同密钥应得到不同摘要")
	}
	if _, err := NewSigner([]byte("too short")); err == nil {
		t.Error("过短的密钥应被拒绝")
	}
}

func TestCSRFTokenIsBoundToSession(t *testing.T) {
	signer, _ := NewSigner(bytes.Repeat([]byte("s"), 32))
	token := signer.CSRFToken(PurposeAdminCSRF, "session-a")
	if !signer.VerifyCSRF(PurposeAdminCSRF, "session-a", token) {
		t.Fatal("本会话的令牌应通过")
	}
	for _, c := range []struct {
		purpose        Purpose
		session, token string
	}{
		{PurposeAdminCSRF, "session-b", token},
		{PurposeBuyerCSRF, "session-a", token},
		{PurposeAdminCSRF, "session-a", ""},
		{PurposeAdminCSRF, "", token},
		{PurposeAdminCSRF, "session-a", "not base64!"},
	} {
		if signer.VerifyCSRF(c.purpose, c.session, c.token) {
			t.Errorf("%+v 应被拒绝", c)
		}
	}
}

func TestRandomGenerators(t *testing.T) {
	a, _ := NewToken()
	b, _ := NewToken()
	if len(a) != 43 || a == b {
		t.Errorf("令牌应为 43 位且互不相同: %s %s", a, b)
	}
	secret, _ := NewReadableSecret(16)
	if len(secret) != 16 || strings.ContainsAny(secret, "01OIL") || strings.ToUpper(secret) != secret {
		t.Errorf("易读密码不符合字母表: %s", secret)
	}
	code, _ := NewNumericCode(6)
	if len(code) != 6 || strings.Trim(code, "0123456789") != "" {
		t.Errorf("验证码应为 6 位数字: %s", code)
	}
	if _, err := NewReadableSecret(0); err == nil {
		t.Error("长度为 0 应报错")
	}
}
