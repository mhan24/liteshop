// Package config 读取并校验环境变量。
//
// 每个子命令只校验自己需要的项：healthcheck 不需要密钥，migrate 只需要数据库，
// 这样运维脚本不必为一次迁移准备整套生产密钥。
package config

import (
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// Command 是需要配置的子命令。
type Command string

const (
	CmdServe       Command = "serve"
	CmdWorker      Command = "worker"
	CmdMigrate     Command = "migrate"
	CmdSeed        Command = "seed"
	CmdHealthcheck Command = "healthcheck"
	CmdOpenAPI     Command = "openapi"
)

// PaymentDriver 是支付网关实现。
type PaymentDriver string

const (
	PaymentLitePay PaymentDriver = "litepay"
	PaymentMock    PaymentDriver = "mock"
)

// WorkerMode 决定 River Worker 是否随 serve 进程启动。
type WorkerMode string

const (
	WorkerEmbedded WorkerMode = "embedded"
	WorkerExternal WorkerMode = "external"
)

// EncryptionKey 是密钥环中的一把 256 位主密钥。
type EncryptionKey struct {
	ID  string
	Key []byte
}

// Config 是进程配置。未被当前子命令校验的字段保持零值。
type Config struct {
	DatabaseURL    string
	SiteURL        *url.URL
	AdminPath      string
	ListenAddr     string
	SessionSecret  []byte
	EncryptionKeys []EncryptionKey // 首位用于加密，全部参与解密
	PaymentDriver  PaymentDriver
	WorkerMode     WorkerMode
	LogLevel       string
}

// Getenv 与 os.Getenv 同签名，便于测试注入。
type Getenv func(string) string

const (
	defaultAdminPath  = "/admin"
	defaultListenAddr = ":8080"
	minSecretBytes    = 32
)

// Load 读取 cmd 需要的环境变量；一次性返回全部问题，避免逐项试错。
func Load(cmd Command, getenv Getenv) (*Config, error) {
	get := func(key string) string { return strings.TrimSpace(getenv(key)) }
	cfg := &Config{LogLevel: orDefault(get("LOG_LEVEL"), "info")}
	var problems []string
	fail := func(format string, args ...any) { problems = append(problems, fmt.Sprintf(format, args...)) }

	needs := requirements(cmd)

	if needs.listen {
		cfg.ListenAddr = orDefault(get("LISTEN_ADDR"), defaultListenAddr)
	}
	if needs.database {
		cfg.DatabaseURL = get("DATABASE_URL")
		if err := validateDatabaseURL(cfg.DatabaseURL); err != nil {
			fail("DATABASE_URL %v", err)
		}
	}
	if needs.site {
		site, err := ParseSiteURL(get("SITE_URL"))
		if err != nil {
			fail("SITE_URL %v", err)
		}
		cfg.SiteURL = site

		cfg.AdminPath = orDefault(get("ADMIN_PATH"), defaultAdminPath)
		if err := ValidateAdminPath(cfg.AdminPath); err != nil {
			fail("ADMIN_PATH %v", err)
		}

		cfg.PaymentDriver = PaymentDriver(orDefault(get("PAYMENT_DRIVER"), string(PaymentLitePay)))
		if cfg.PaymentDriver != PaymentLitePay && cfg.PaymentDriver != PaymentMock {
			fail("PAYMENT_DRIVER 只能是 litepay 或 mock")
		}
	}
	if needs.secrets {
		cfg.SessionSecret = []byte(getenv("SESSION_SECRET"))
		if len(cfg.SessionSecret) < minSecretBytes {
			fail("SESSION_SECRET 至少需要 %d 字节", minSecretBytes)
		}
		keys, err := ParseEncryptionKeys(get("DATA_ENCRYPTION_KEYS"))
		if err != nil {
			fail("DATA_ENCRYPTION_KEYS %v", err)
		}
		cfg.EncryptionKeys = keys
	}
	if needs.workerMode {
		cfg.WorkerMode = WorkerMode(orDefault(get("WORKER_MODE"), string(WorkerEmbedded)))
		if cfg.WorkerMode != WorkerEmbedded && cfg.WorkerMode != WorkerExternal {
			fail("WORKER_MODE 只能是 embedded 或 external")
		}
	}

	if len(problems) > 0 {
		return nil, errors.New("配置无效：\n  - " + strings.Join(problems, "\n  - "))
	}
	return cfg, nil
}

type requirement struct {
	listen, database, site, secrets, workerMode bool
}

func requirements(cmd Command) requirement {
	switch cmd {
	case CmdServe:
		return requirement{listen: true, database: true, site: true, secrets: true, workerMode: true}
	case CmdWorker:
		return requirement{database: true, site: true, secrets: true}
	case CmdSeed:
		return requirement{database: true, secrets: true}
	case CmdMigrate:
		return requirement{database: true}
	case CmdHealthcheck:
		return requirement{listen: true}
	default: // openapi 等纯离线命令
		return requirement{}
	}
}

func orDefault(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func validateDatabaseURL(raw string) error {
	if raw == "" {
		return errors.New("未设置")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.Host == "" {
		return errors.New("必须是 postgres:// 连接串")
	}
	return nil
}

// ParseSiteURL 校验对外站点根地址：只接受不带路径、查询与凭据的 http(s) 源。
func ParseSiteURL(raw string) (*url.URL, error) {
	if raw == "" {
		return nil, errors.New("未设置")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("必须是 http(s):// 开头的站点根地址")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, errors.New("只能是站点根地址，不能带路径、查询或账号")
	}
	u.Path = ""
	return u, nil
}

var adminSegment = regexp.MustCompile(`^[A-Za-z0-9._~@-]+$`)

// reservedPrefixes 由服务端自身占用，后台不能挂在它们上面或下面。
// /assets 是前台商城静态资源目录。
var reservedPrefixes = []string{"/api", "/health", "/assets"}

// ValidateAdminPath 校验后台挂载路径。
func ValidateAdminPath(p string) error {
	if !strings.HasPrefix(p, "/") {
		return errors.New("必须以 / 开头")
	}
	if p == "/" {
		return errors.New("不能是站点根路径 /")
	}
	if strings.HasSuffix(p, "/") {
		return errors.New("不能以 / 结尾")
	}
	for _, seg := range strings.Split(p[1:], "/") {
		if seg == "." || seg == ".." || !adminSegment.MatchString(seg) {
			return fmt.Errorf("路径段 %q 无效：每段只能包含字母、数字和 . _ ~ @ -", seg)
		}
	}
	lower := strings.ToLower(p)
	for _, reserved := range reservedPrefixes {
		if lower == reserved || strings.HasPrefix(lower, reserved+"/") {
			return fmt.Errorf("不能使用保留前缀 %s", reserved)
		}
	}
	return nil
}

var keyID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// ParseEncryptionKeys 解析 "k2:<64 位 hex>,k1:<64 位 hex>" 形式的密钥环。
func ParseEncryptionKeys(raw string) ([]EncryptionKey, error) {
	if raw == "" {
		return nil, errors.New("未设置")
	}
	var keys []EncryptionKey
	seen := map[string]bool{}
	for _, entry := range strings.Split(raw, ",") {
		id, hexKey, ok := strings.Cut(strings.TrimSpace(entry), ":")
		if !ok || !keyID.MatchString(id) {
			return nil, errors.New("每项必须是 <密钥编号>:<hex>，编号只能包含字母、数字、_ 和 -")
		}
		if seen[id] {
			return nil, fmt.Errorf("密钥编号 %s 重复", id)
		}
		seen[id] = true
		key, err := hex.DecodeString(hexKey)
		if err != nil || len(key) != 32 {
			return nil, fmt.Errorf("密钥 %s 必须是 64 位十六进制（32 字节）", id)
		}
		keys = append(keys, EncryptionKey{ID: id, Key: key})
	}
	return keys, nil
}
