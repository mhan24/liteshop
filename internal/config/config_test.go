package config

import (
	"strings"
	"testing"
)

const testKey = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

func env(values map[string]string) Getenv {
	return func(key string) string { return values[key] }
}

func validServeEnv() map[string]string {
	return map[string]string{
		"DATABASE_URL":         "postgres://liteshop:pw@localhost:5432/liteshop",
		"SITE_URL":             "https://shop.example.com/",
		"SESSION_SECRET":       strings.Repeat("s", 32),
		"DATA_ENCRYPTION_KEYS": "k2:" + testKey + ", k1:" + testKey,
	}
}

func TestLoadServeDefaults(t *testing.T) {
	cfg, err := Load(CmdServe, env(validServeEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AdminPath != "/admin" || cfg.ListenAddr != ":8080" || cfg.PaymentDriver != PaymentLitePay || cfg.WorkerMode != WorkerEmbedded {
		t.Fatalf("默认值不符: %+v", cfg)
	}
	if cfg.SiteURL.String() != "https://shop.example.com" {
		t.Fatalf("SITE_URL 应去掉结尾斜杠，得到 %s", cfg.SiteURL)
	}
	if len(cfg.EncryptionKeys) != 2 || cfg.EncryptionKeys[0].ID != "k2" {
		t.Fatalf("密钥环顺序不符: %+v", cfg.EncryptionKeys)
	}
}

func TestLoadReportsEveryProblem(t *testing.T) {
	_, err := Load(CmdServe, env(map[string]string{"ADMIN_PATH": "/api/x", "PAYMENT_DRIVER": "stripe"}))
	if err == nil {
		t.Fatal("应当失败")
	}
	for _, want := range []string{"DATABASE_URL", "SITE_URL", "ADMIN_PATH", "PAYMENT_DRIVER", "SESSION_SECRET", "DATA_ENCRYPTION_KEYS"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("错误信息缺少 %s: %v", want, err)
		}
	}
}

func TestLoadOnlyChecksWhatTheCommandNeeds(t *testing.T) {
	if _, err := Load(CmdMigrate, env(map[string]string{"DATABASE_URL": "postgres://u@h/db"})); err != nil {
		t.Fatalf("migrate 只需要 DATABASE_URL: %v", err)
	}
	if _, err := Load(CmdHealthcheck, env(nil)); err != nil {
		t.Fatalf("healthcheck 不需要任何密钥: %v", err)
	}
	if _, err := Load(CmdOpenAPI, env(nil)); err != nil {
		t.Fatalf("openapi 是离线命令: %v", err)
	}
}

func TestValidateAdminPath(t *testing.T) {
	valid := []string{"/admin", "/ops/console", "/a.b_c~d@e-f", "/apix", "/healthy"}
	for _, p := range valid {
		if err := ValidateAdminPath(p); err != nil {
			t.Errorf("%q 应当有效: %v", p, err)
		}
	}
	invalid := []string{"", "admin", "/", "/admin/", "/a//b", "/a/../b", "/a/.", "/a b", "/a?b", "/a#b", "/a%2f", "/a*",
		"/api", "/API", "/api/admin", "/health", "/health/x", "/assets", "/assets/x"}
	for _, p := range invalid {
		if err := ValidateAdminPath(p); err == nil {
			t.Errorf("%q 应当被拒绝", p)
		}
	}
}

func TestParseSiteURL(t *testing.T) {
	for _, raw := range []string{"", "shop.example.com", "ftp://x", "https://x/path", "https://x?q=1", "https://u:p@x"} {
		if _, err := ParseSiteURL(raw); err == nil {
			t.Errorf("%q 应当被拒绝", raw)
		}
	}
}

func TestParseEncryptionKeys(t *testing.T) {
	for _, raw := range []string{"", testKey, "k1:abcd", "k1:" + testKey + ",k1:" + testKey, "bad id:" + testKey, "k1:zz" + testKey[2:]} {
		if _, err := ParseEncryptionKeys(raw); err == nil {
			t.Errorf("%q 应当被拒绝", raw)
		}
	}
}
