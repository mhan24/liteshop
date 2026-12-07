package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/netguard"
	"liteshop/internal/notify"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
)

// 配置分组键，与 settings.group_key 的 CHECK 约束一致。
const (
	groupSite      = "site"
	groupLitePay   = "litepay"
	groupSMTP      = "smtp"
	groupTurnstile = "turnstile"
	groupTelegram  = "telegram"
)

// 以下 *Data 是各分组在 settings.data 中的存储形态；密钥字段保存 enc:v2 密文。

type siteData struct {
	SiteName          string `json:"siteName"`
	SupportURL        string `json:"supportUrl"`
	Announcement      string `json:"announcement"`
	LowStockThreshold int    `json:"lowStockThreshold"`
}

type litePayData struct {
	Enabled        bool   `json:"enabled"`
	APIBase        string `json:"apiBase"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
	Currencies     string `json:"currencies"`
	Reselect       bool   `json:"reselect"`
}

type smtpData struct {
	Enabled     bool   `json:"enabled"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	ImplicitTLS bool   `json:"implicitTls"`
	Username    string `json:"username"`
	PasswordEnc string `json:"passwordEnc"`
	From        string `json:"from"`
}

type turnstileData struct {
	Enabled   bool   `json:"enabled"`
	SiteKey   string `json:"siteKey"`
	SecretEnc string `json:"secretEnc"`
	// FailOpen 为 true 时，Turnstile 服务不可达不阻断买家操作（仍受限流保护）。
	FailOpen bool `json:"failOpen"`
}

type telegramData struct {
	Enabled     bool   `json:"enabled"`
	BotTokenEnc string `json:"botTokenEnc"`
	ChatID      string `json:"chatId"`
}

// settingsState 是全部分组的当前值与版本。尚未保存过的分组取默认值，版本为 1。
type settingsState struct {
	site      siteData
	litepay   litePayData
	smtp      smtpData
	turnstile turnstileData
	telegram  telegramData
	versions  map[string]int32
}

func defaultSettings() *settingsState {
	return &settingsState{
		site:    siteData{SiteName: "LiteShop", LowStockThreshold: 5},
		litepay: litePayData{TimeoutSeconds: int(payment.DefaultTimeout / time.Second), Reselect: true},
		smtp:    smtpData{Port: 587},
		versions: map[string]int32{
			groupSite: 1, groupLitePay: 1, groupSMTP: 1, groupTurnstile: 1, groupTelegram: 1,
		},
	}
}

func (st *settingsState) target(group string) any {
	switch group {
	case groupSite:
		return &st.site
	case groupLitePay:
		return &st.litepay
	case groupSMTP:
		return &st.smtp
	case groupTurnstile:
		return &st.turnstile
	case groupTelegram:
		return &st.telegram
	}
	return nil
}

func (s *Service) loadSettings(ctx context.Context, q *sqlcgen.Queries) (*settingsState, error) {
	rows, err := q.ListSettings(ctx)
	if err != nil {
		return nil, fmt.Errorf("读取站点配置: %w", err)
	}
	st := defaultSettings()
	for _, row := range rows {
		target := st.target(row.GroupKey)
		if target == nil {
			continue
		}
		if err := json.Unmarshal(row.Data, target); err != nil {
			return nil, fmt.Errorf("站点配置 %s 已损坏: %w", row.GroupKey, err)
		}
		st.versions[row.GroupKey] = row.Version
	}
	return st, nil
}

// decryptSetting 解密配置里的密钥字段；空值返回空串。
func (s *Service) decryptSetting(enc string) (string, error) {
	if enc == "" {
		return "", nil
	}
	return s.Keyring.Decrypt(crypto.FieldSettingsSecret, enc)
}

// smtpConfig 返回可用的发信配置；未启用或不完整时 ok 为 false。
func (s *Service) smtpConfig(st *settingsState) (cfg notify.SMTPConfig, ok bool, err error) {
	password, err := s.decryptSetting(st.smtp.PasswordEnc)
	if err != nil {
		return cfg, false, fmt.Errorf("解密 SMTP 密码: %w", err)
	}
	cfg = notify.SMTPConfig{
		Host: st.smtp.Host, Port: st.smtp.Port, ImplicitTLS: st.smtp.ImplicitTLS,
		Username: st.smtp.Username, Password: password, From: st.smtp.From,
	}
	return cfg, st.smtp.Enabled && cfg.Ready(), nil
}

// ---- 对外视图 ----

// PublicSite 是商城前台可见的站点信息。
type PublicSite struct {
	SiteName         string
	SupportURL       string
	Announcement     string
	TurnstileSiteKey string // 空表示未启用人机验证
	PaymentReady     bool
	// EmailReady 为 false 时前台隐藏依赖邮件验证码的注册与找回密码入口。
	EmailReady bool
}

// PublicSite 返回前台站点信息。
func (s *Service) PublicSite(ctx context.Context) (PublicSite, error) {
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return PublicSite{}, err
	}
	out := PublicSite{SiteName: st.site.SiteName, SupportURL: st.site.SupportURL, Announcement: st.site.Announcement}
	if st.turnstile.Enabled && st.turnstile.SiteKey != "" && st.turnstile.SecretEnc != "" {
		out.TurnstileSiteKey = st.turnstile.SiteKey
	}
	_, _, gwErr := s.activeGateway(ctx, s.queries, st)
	out.PaymentReady = gwErr == nil
	_, out.EmailReady, _ = s.smtpConfig(st)
	return out, nil
}

// SiteSettings 是「站点」分组。
type SiteSettings struct {
	SiteName          string
	SupportURL        string
	Announcement      string
	LowStockThreshold int
}

// LitePaySettings 是「LitePay 收款」分组。
type LitePaySettings struct {
	Enabled        bool
	APIBase        string
	TimeoutSeconds int
	Currencies     string
	Reselect       bool
}

// SMTPSettings 是「邮件」分组。
type SMTPSettings struct {
	Enabled     bool
	Host        string
	Port        int
	ImplicitTLS bool
	Username    string
	From        string
}

// TurnstileSettings 是「人机验证」分组。
type TurnstileSettings struct {
	Enabled  bool
	SiteKey  string
	FailOpen bool
}

// TelegramSettings 是「Telegram 告警」分组。
type TelegramSettings struct {
	Enabled bool
	ChatID  string
}

// AdminSettings 是后台设置页的完整视图。密钥只回报「是否已设置」，从不回显。
type AdminSettings struct {
	Site               SiteSettings
	SiteVersion        int32
	LitePay            LitePaySettings
	LitePayVersion     int32
	LitePayHasToken    bool
	SMTP               SMTPSettings
	SMTPVersion        int32
	SMTPHasPassword    bool
	Turnstile          TurnstileSettings
	TurnstileVersion   int32
	TurnstileHasSecret bool
	Telegram           TelegramSettings
	TelegramVersion    int32
	TelegramHasToken   bool
	// 以下由环境变量决定，后台只读展示。
	PaymentDriver string
	SiteURL       string
	NotifyURL     string
}

// AdminSettings 返回后台设置（仅店主）。
func (s *Service) AdminSettings(ctx context.Context, actor domain.Actor) (AdminSettings, error) {
	if err := actor.RequireOwner(); err != nil {
		return AdminSettings{}, err
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return AdminSettings{}, err
	}
	_, credErr := s.queries.GetActiveGatewayCredential(ctx, sqlcgen.PaymentChannelLitepay)
	if credErr != nil && !isNoRows(credErr) {
		return AdminSettings{}, credErr
	}
	return AdminSettings{
		Site:            SiteSettings(st.site),
		SiteVersion:     st.versions[groupSite],
		LitePay:         LitePaySettings(st.litepay),
		LitePayVersion:  st.versions[groupLitePay],
		LitePayHasToken: credErr == nil,
		SMTP: SMTPSettings{
			Enabled: st.smtp.Enabled, Host: st.smtp.Host, Port: st.smtp.Port, ImplicitTLS: st.smtp.ImplicitTLS,
			Username: st.smtp.Username, From: st.smtp.From,
		},
		SMTPVersion:        st.versions[groupSMTP],
		SMTPHasPassword:    st.smtp.PasswordEnc != "",
		Turnstile:          TurnstileSettings{Enabled: st.turnstile.Enabled, SiteKey: st.turnstile.SiteKey, FailOpen: st.turnstile.FailOpen},
		TurnstileVersion:   st.versions[groupTurnstile],
		TurnstileHasSecret: st.turnstile.SecretEnc != "",
		Telegram:           TelegramSettings{Enabled: st.telegram.Enabled, ChatID: st.telegram.ChatID},
		TelegramVersion:    st.versions[groupTelegram],
		TelegramHasToken:   st.telegram.BotTokenEnc != "",
		PaymentDriver:      string(s.Driver),
		SiteURL:            s.SiteURL,
		NotifyURL:          s.notifyURL(s.Driver),
	}, nil
}

// SecretInput 描述对一个密钥字段的修改：Value 非空表示替换，Clear 表示清除，
// 两者皆无表示保持不变。（不用魔法字符串表达「清除」。）
type SecretInput struct {
	Value *string
	Clear bool
}

func (in SecretInput) replacement() (string, bool) {
	if in.Value == nil {
		return "", false
	}
	v := strings.TrimSpace(*in.Value)
	return v, v != ""
}

// applySecret 计算密钥字段的新密文。
func (s *Service) applySecret(current string, in SecretInput, field string, maxLen int) (string, error) {
	if value, ok := in.replacement(); ok {
		if len(value) > maxLen || !storable(value) {
			return "", domain.FieldError(field, "内容过长或包含非法字符")
		}
		return s.Keyring.Encrypt(crypto.FieldSettingsSecret, value)
	}
	if in.Clear {
		return "", nil
	}
	return current, nil
}

// saveGroup 在行锁与乐观锁保护下保存一个配置分组。mutate 读取并修改 st 中对应分组，
// 也可以在同一事务里做附带写入（如轮换网关凭据）。
func (s *Service) saveGroup(ctx context.Context, actor domain.Actor, group string, version int32, mutate func(q *sqlcgen.Queries, st *settingsState) error) (int32, error) {
	if err := actor.RequireOwner(); err != nil {
		return 0, err
	}
	var next int32
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		row, err := q.LockSettings(ctx, group)
		if err != nil {
			return err
		}
		if row.Version != version {
			return errVersionConflict
		}
		st, err := s.loadSettings(ctx, q)
		if err != nil {
			return err
		}
		if err := mutate(q, st); err != nil {
			return err
		}
		data, err := json.Marshal(st.target(group))
		if err != nil {
			return err
		}
		next, err = q.SaveSettings(ctx, sqlcgen.SaveSettingsParams{Data: data, GroupKey: group, Version: version})
		if err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "settings."+group, "")
	})
	return next, err
}

// SaveSiteSettings 保存「站点」分组，返回新版本号。
func (s *Service) SaveSiteSettings(ctx context.Context, actor domain.Actor, version int32, in SiteSettings) (int32, error) {
	in.SiteName = strings.TrimSpace(in.SiteName)
	in.SupportURL = strings.TrimSpace(in.SupportURL)
	in.Announcement = strings.TrimSpace(in.Announcement)
	switch {
	case in.SiteName == "" || runeLen(in.SiteName) > 60 || !storable(in.SiteName):
		return 0, domain.FieldError("siteName", "站点名称需为 1–60 个字符")
	case runeLen(in.Announcement) > 2000 || !storable(in.Announcement):
		return 0, domain.FieldError("announcement", "公告最多 2000 个字符")
	case in.LowStockThreshold < 0 || in.LowStockThreshold > 100_000:
		return 0, domain.FieldError("lowStockThreshold", "低库存阈值需在 0–100000 之间")
	}
	if in.SupportURL != "" {
		u, err := url.Parse(in.SupportURL)
		if err != nil || len(in.SupportURL) > 500 || !storable(in.SupportURL) || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return 0, domain.FieldError("supportUrl", "客服链接需为 http(s) 地址")
		}
	}
	return s.saveGroup(ctx, actor, groupSite, version, func(_ *sqlcgen.Queries, st *settingsState) error {
		st.site = siteData(in)
		return nil
	})
}

var currenciesPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,32}(,[A-Za-z0-9._-]{1,32}){0,19}$`)

// SaveLitePaySettings 保存「LitePay 收款」分组。
//
// 令牌保存在 gateway_credentials：替换令牌会停用旧凭据并新增一条，
// 旧支付仍引用旧凭据，轮换后它们的回调照常验签。
// 修改网关地址时必须重新填写令牌，防止把现有令牌发给另一个主机。
func (s *Service) SaveLitePaySettings(ctx context.Context, actor domain.Actor, version int32, in LitePaySettings, token SecretInput) (int32, error) {
	in.APIBase = strings.TrimSpace(in.APIBase)
	in.Currencies = strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(in.Currencies), " ", ""))
	if in.APIBase != "" {
		origin, err := netguard.NormalizeOrigin(in.APIBase, netguard.AllowPrivate)
		if err != nil || len(origin) > 300 {
			return 0, domain.FieldError("apiBase", "网关地址需为不带路径的 http(s) 根地址")
		}
		in.APIBase = origin
	}
	if in.Currencies != "" && !currenciesPattern.MatchString(in.Currencies) {
		return 0, domain.FieldError("currencies", "币种需为逗号分隔的代码，如 USDT,USDC")
	}
	timeout := time.Duration(in.TimeoutSeconds) * time.Second
	if timeout < payment.MinTimeout || timeout > payment.MaxTimeout {
		return 0, domain.FieldError("timeoutSeconds", "支付有效期需在 120 秒到 24 小时之间")
	}
	newToken, hasNewToken := token.replacement()
	if hasNewToken && (len(newToken) > 500 || !storable(newToken)) {
		return 0, domain.FieldError("token", "令牌过长或包含非法字符")
	}

	return s.saveGroup(ctx, actor, groupLitePay, version, func(q *sqlcgen.Queries, st *settingsState) error {
		cred, err := q.GetActiveGatewayCredential(ctx, sqlcgen.PaymentChannelLitepay)
		hasCred := err == nil
		if err != nil && !isNoRows(err) {
			return err
		}
		switch {
		case hasNewToken:
			if in.APIBase == "" {
				return domain.FieldError("apiBase", "填写令牌前请先填写网关地址")
			}
			enc, err := s.Keyring.Encrypt(crypto.FieldGatewayToken, newToken)
			if err != nil {
				return err
			}
			if err := q.DeactivateGatewayCredentials(ctx, sqlcgen.PaymentChannelLitepay); err != nil {
				return err
			}
			if _, err := q.InsertGatewayCredential(ctx, sqlcgen.InsertGatewayCredentialParams{
				Channel: sqlcgen.PaymentChannelLitepay, Origin: in.APIBase, TokenEnc: enc,
			}); err != nil {
				return err
			}
			hasCred = true
		case token.Clear:
			if err := q.DeactivateGatewayCredentials(ctx, sqlcgen.PaymentChannelLitepay); err != nil {
				return err
			}
			hasCred = false
		case hasCred && cred.Origin != in.APIBase:
			return domain.FieldError("token", "修改网关地址后需要重新填写令牌")
		}
		if in.Enabled && (in.APIBase == "" || !hasCred) {
			return domain.FieldError("enabled", "启用收款前请填写网关地址与令牌")
		}
		st.litepay = litePayData(in)
		return nil
	})
}

// SaveSMTPSettings 保存「邮件」分组。
func (s *Service) SaveSMTPSettings(ctx context.Context, actor domain.Actor, version int32, in SMTPSettings, password SecretInput) (int32, error) {
	in.Host = strings.ToLower(strings.TrimSpace(in.Host))
	in.Username = strings.TrimSpace(in.Username)
	in.From = strings.TrimSpace(in.From)
	switch {
	case len(in.Host) > 255 || strings.ContainsAny(in.Host, " /\\@:\r\n\t") || !storable(in.Host):
		return 0, domain.FieldError("host", "SMTP 主机名无效")
	case in.Port < 1 || in.Port > 65535:
		return 0, domain.FieldError("port", "端口需在 1–65535 之间")
	case len(in.Username) > 200 || !storable(in.Username):
		return 0, domain.FieldError("username", "账号过长或包含非法字符")
	case in.From != "" && (len(in.From) > 300 || !storable(in.From) || !notify.ValidSender(in.From)):
		return 0, domain.FieldError("from", "发件人格式无效，例如 LiteShop <no-reply@example.com>")
	}
	return s.saveGroup(ctx, actor, groupSMTP, version, func(_ *sqlcgen.Queries, st *settingsState) error {
		enc, err := s.applySecret(st.smtp.PasswordEnc, password, "password", 500)
		if err != nil {
			return err
		}
		next := smtpData{
			Enabled: in.Enabled, Host: in.Host, Port: in.Port, ImplicitTLS: in.ImplicitTLS,
			Username: in.Username, PasswordEnc: enc, From: in.From,
		}
		if next.Enabled {
			switch {
			case next.Host == "":
				return domain.FieldError("host", "启用邮件前请填写 SMTP 主机")
			case next.From == "":
				return domain.FieldError("from", "启用邮件前请填写发件人")
			case next.Username != "" && next.PasswordEnc == "":
				return domain.FieldError("password", "填写了账号时需要同时填写密码")
			}
		}
		st.smtp = next
		return nil
	})
}

// SaveTurnstileSettings 保存「人机验证」分组。
func (s *Service) SaveTurnstileSettings(ctx context.Context, actor domain.Actor, version int32, in TurnstileSettings, secret SecretInput) (int32, error) {
	in.SiteKey = strings.TrimSpace(in.SiteKey)
	if len(in.SiteKey) > 200 || !storable(in.SiteKey) || strings.ContainsAny(in.SiteKey, " \r\n\t\"'<>") {
		return 0, domain.FieldError("siteKey", "站点密钥无效")
	}
	return s.saveGroup(ctx, actor, groupTurnstile, version, func(_ *sqlcgen.Queries, st *settingsState) error {
		enc, err := s.applySecret(st.turnstile.SecretEnc, secret, "secret", 500)
		if err != nil {
			return err
		}
		if in.Enabled && (in.SiteKey == "" || enc == "") {
			return domain.FieldError("enabled", "启用人机验证前请填写站点密钥与服务端密钥")
		}
		st.turnstile = turnstileData{Enabled: in.Enabled, SiteKey: in.SiteKey, SecretEnc: enc, FailOpen: in.FailOpen}
		return nil
	})
}

var telegramChatPattern = regexp.MustCompile(`^(-?\d{1,20}|@[A-Za-z0-9_]{4,64})$`)

// SaveTelegramSettings 保存「Telegram 告警」分组。
func (s *Service) SaveTelegramSettings(ctx context.Context, actor domain.Actor, version int32, in TelegramSettings, botToken SecretInput) (int32, error) {
	in.ChatID = strings.TrimSpace(in.ChatID)
	if in.ChatID != "" && !telegramChatPattern.MatchString(in.ChatID) {
		return 0, domain.FieldError("chatId", "Chat ID 需为数字或 @频道名")
	}
	return s.saveGroup(ctx, actor, groupTelegram, version, func(_ *sqlcgen.Queries, st *settingsState) error {
		enc, err := s.applySecret(st.telegram.BotTokenEnc, botToken, "botToken", 200)
		if err != nil {
			return err
		}
		if in.Enabled && (in.ChatID == "" || enc == "") {
			return domain.FieldError("enabled", "启用告警前请填写 Bot Token 与 Chat ID")
		}
		st.telegram = telegramData{Enabled: in.Enabled, BotTokenEnc: enc, ChatID: in.ChatID}
		return nil
	})
}

var ruleSettingsTest = ratelimit.Rule{Namespace: ratelimit.NamespaceAdmin, Name: "settings-test", Limit: 10, Window: 10 * time.Minute}

// SendTestEmail 用已保存的 SMTP 配置发一封测试邮件（仅店主）。
// 不要求分组已启用，方便先测通再启用。
func (s *Service) SendTestEmail(ctx context.Context, actor domain.Actor, to string) error {
	if err := actor.RequireOwner(); err != nil {
		return err
	}
	to = normalizeEmail(to)
	if to == "" {
		return domain.FieldError("to", "收件邮箱无效")
	}
	if err := s.limit(ctx, ruleSettingsTest, fmt.Sprint(actor.AdminID)); err != nil {
		return err
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return err
	}
	cfg, _, err := s.smtpConfig(st)
	if err != nil {
		return err
	}
	if !cfg.Ready() {
		return domain.Errorf(domain.CodeConflict, "请先保存完整的 SMTP 配置")
	}
	err = s.Mailer.Send(ctx, cfg, notify.Email{
		To:      to,
		Subject: "【" + st.site.SiteName + "】测试邮件",
		Text:    "这是一封来自 " + st.site.SiteName + " 的测试邮件。收到它说明发信配置可用。",
	})
	if err != nil {
		return domain.Errorf(domain.CodeUnavailable, "发送失败：%s", clip(err.Error(), 300))
	}
	return nil
}

// SendTestTelegram 用已保存的配置发一条测试告警（仅店主）。
func (s *Service) SendTestTelegram(ctx context.Context, actor domain.Actor) error {
	if err := actor.RequireOwner(); err != nil {
		return err
	}
	if err := s.limit(ctx, ruleSettingsTest, fmt.Sprint(actor.AdminID)); err != nil {
		return err
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return err
	}
	token, err := s.decryptSetting(st.telegram.BotTokenEnc)
	if err != nil {
		return err
	}
	if token == "" || st.telegram.ChatID == "" {
		return domain.Errorf(domain.CodeConflict, "请先保存 Bot Token 与 Chat ID")
	}
	if err := s.Telegram.Send(ctx, token, st.telegram.ChatID, "✅ "+st.site.SiteName+" 测试告警：配置可用。"); err != nil {
		return domain.Errorf(domain.CodeUnavailable, "发送失败：%s", clip(err.Error(), 300))
	}
	return nil
}

// ---- 限流与人机验证 ----

// limit 按规则计数；超限返回 CodeRateLimited。
// 限流存储故障时放行并记录日志：限流是保护手段，不应成为单点故障。
func (s *Service) limit(ctx context.Context, rule ratelimit.Rule, key string) error {
	decision, err := s.Limiter.Allow(ctx, rule, key)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		s.Logger.Warn("限流存储不可用，本次放行", "rule", rule.Name, "error", err)
		return nil
	}
	if decision.Allowed {
		return nil
	}
	e := domain.Errorf(domain.CodeRateLimited, "操作过于频繁，请稍后再试")
	e.RetryAfterSeconds = max(int(decision.RetryAfter/time.Second), 1)
	return e
}

// verifyHuman 校验人机验证令牌；未启用时直接通过。
func (s *Service) verifyHuman(ctx context.Context, st *settingsState, token, clientIP string) error {
	if !st.turnstile.Enabled || st.turnstile.SiteKey == "" || st.turnstile.SecretEnc == "" {
		return nil
	}
	if token == "" || len(token) > 4096 {
		return domain.Errorf(domain.CodeVerificationFailed, "请完成人机验证")
	}
	secret, err := s.decryptSetting(st.turnstile.SecretEnc)
	if err != nil {
		return fmt.Errorf("解密 Turnstile 密钥: %w", err)
	}
	ok, err := s.Turnstile.Verify(ctx, secret, token, clientIP)
	if err != nil {
		if st.turnstile.FailOpen {
			s.Logger.Warn("人机验证服务不可用，按配置放行", "error", err)
			return nil
		}
		return domain.Errorf(domain.CodeUnavailable, "人机验证服务暂时不可用，请稍后再试")
	}
	if !ok {
		return domain.Errorf(domain.CodeVerificationFailed, "人机验证未通过，请重试")
	}
	return nil
}

// ---- 收款网关 ----

// notifyURL 是网关回调地址。
func (s *Service) notifyURL(channel payment.Channel) string {
	return s.SiteURL + "/api/webhooks/" + string(channel)
}

// activeGateway 返回当前收款驱动的网关参数与凭据 ID（Mock 没有凭据）。
// 收款未配置或已停用时返回 CodePaymentUnavailable。
func (s *Service) activeGateway(ctx context.Context, q *sqlcgen.Queries, st *settingsState) (payment.Gateway, *int64, error) {
	unavailable := domain.Errorf(domain.CodePaymentUnavailable, "收款通道暂未开放，请稍后再试")
	if s.Driver == payment.ChannelMock {
		return payment.MockGateway(), nil, nil
	}
	if !st.litepay.Enabled || st.litepay.APIBase == "" {
		return payment.Gateway{}, nil, unavailable
	}
	cred, err := q.GetActiveGatewayCredential(ctx, sqlcgen.PaymentChannelLitepay)
	if isNoRows(err) || (err == nil && cred.Origin != st.litepay.APIBase) {
		return payment.Gateway{}, nil, unavailable
	}
	if err != nil {
		return payment.Gateway{}, nil, err
	}
	gw, err := s.gatewayFor(st, cred)
	if err != nil {
		return payment.Gateway{}, nil, err
	}
	return gw, &cred.ID, nil
}

// gatewayFor 用指定凭据组装网关参数（撤单与验签要用建单时的凭据）。
func (s *Service) gatewayFor(st *settingsState, cred sqlcgen.GatewayCredential) (payment.Gateway, error) {
	token, err := s.Keyring.Decrypt(crypto.FieldGatewayToken, cred.TokenEnc)
	if err != nil {
		return payment.Gateway{}, fmt.Errorf("解密网关令牌: %w", err)
	}
	return payment.Gateway{
		Channel:    payment.Channel(cred.Channel),
		APIBase:    cred.Origin,
		Token:      token,
		Currencies: st.litepay.Currencies,
		Timeout:    payment.NormalizeTimeout(time.Duration(st.litepay.TimeoutSeconds) * time.Second),
		Reselect:   st.litepay.Reselect,
	}, nil
}
