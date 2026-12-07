package api

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"liteshop/internal/service"
)

type SiteSettingsDTO struct {
	SiteName          string `json:"siteName"`
	SupportURL        string `json:"supportUrl,omitempty"`
	Announcement      string `json:"announcement,omitempty"`
	LowStockThreshold int    `json:"lowStockThreshold" doc:"库存降到该值及以下时告警；0 表示不告警"`
}

type LitePaySettingsDTO struct {
	Enabled        bool   `json:"enabled"`
	APIBase        string `json:"apiBase" doc:"网关根地址（不带路径）"`
	TimeoutSeconds int    `json:"timeoutSeconds" doc:"支付有效期（秒）"`
	Currencies     string `json:"currencies,omitempty" doc:"收银台可选币种，逗号分隔；空表示网关默认"`
	Reselect       bool   `json:"reselect" doc:"是否允许买家在收银台重选币种"`
}

type SMTPSettingsDTO struct {
	Enabled     bool   `json:"enabled"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	ImplicitTLS bool   `json:"implicitTls" doc:"连接即 TLS（通常是 465 端口）；否则使用 STARTTLS"`
	Username    string `json:"username,omitempty"`
	From        string `json:"from" doc:"发件人，可带显示名"`
}

type TurnstileSettingsDTO struct {
	Enabled  bool   `json:"enabled"`
	SiteKey  string `json:"siteKey"`
	FailOpen bool   `json:"failOpen" doc:"Turnstile 服务不可达时是否放行"`
}

type TelegramSettingsDTO struct {
	Enabled bool   `json:"enabled"`
	ChatID  string `json:"chatId"`
}

type settingsDTO struct {
	Site               SiteSettingsDTO      `json:"site"`
	SiteVersion        int32                `json:"siteVersion"`
	LitePay            LitePaySettingsDTO   `json:"litepay"`
	LitePayVersion     int32                `json:"litepayVersion"`
	LitePayHasToken    bool                 `json:"litepayHasToken"`
	SMTP               SMTPSettingsDTO      `json:"smtp"`
	SMTPVersion        int32                `json:"smtpVersion"`
	SMTPHasPassword    bool                 `json:"smtpHasPassword"`
	Turnstile          TurnstileSettingsDTO `json:"turnstile"`
	TurnstileVersion   int32                `json:"turnstileVersion"`
	TurnstileHasSecret bool                 `json:"turnstileHasSecret"`
	Telegram           TelegramSettingsDTO  `json:"telegram"`
	TelegramVersion    int32                `json:"telegramVersion"`
	TelegramHasToken   bool                 `json:"telegramHasToken"`
	PaymentDriver      string               `json:"paymentDriver" enum:"litepay,mock" doc:"由环境变量 PAYMENT_DRIVER 决定，只读"`
	SiteURL            string               `json:"siteUrl" doc:"由环境变量 SITE_URL 决定，只读"`
	NotifyURL          string               `json:"notifyUrl" doc:"需要在网关侧放行的回调地址"`
}

// versionOutput 返回分组保存后的新版本号。
type versionOutput struct {
	Body struct {
		Version int32 `json:"version"`
	}
}

func newVersion(v int32, err error) (*versionOutput, error) {
	if err != nil {
		return nil, err
	}
	out := &versionOutput{}
	out.Body.Version = v
	return out, nil
}

func (h *handlers) registerAdminSettings(api huma.API) {
	register(api, operation(http.MethodGet, "/api/admin/settings", "getSettings", "读取全部设置（店主）", tagSettings),
		func(ctx context.Context, _ *empty) (*struct{ Body settingsDTO }, error) {
			s, err := h.svc.AdminSettings(ctx, actor(ctx))
			if err != nil {
				return nil, err
			}
			return &struct{ Body settingsDTO }{settingsDTO{
				Site:               SiteSettingsDTO(s.Site),
				SiteVersion:        s.SiteVersion,
				LitePay:            LitePaySettingsDTO(s.LitePay),
				LitePayVersion:     s.LitePayVersion,
				LitePayHasToken:    s.LitePayHasToken,
				SMTP:               SMTPSettingsDTO(s.SMTP),
				SMTPVersion:        s.SMTPVersion,
				SMTPHasPassword:    s.SMTPHasPassword,
				Turnstile:          TurnstileSettingsDTO(s.Turnstile),
				TurnstileVersion:   s.TurnstileVersion,
				TurnstileHasSecret: s.TurnstileHasSecret,
				Telegram:           TelegramSettingsDTO(s.Telegram),
				TelegramVersion:    s.TelegramVersion,
				TelegramHasToken:   s.TelegramHasToken,
				PaymentDriver:      s.PaymentDriver,
				SiteURL:            s.SiteURL,
				NotifyURL:          s.NotifyURL,
			}}, nil
		})

	register(api, operation(http.MethodPut, "/api/admin/settings/site", "saveSiteSettings", "保存站点设置", tagSettings),
		func(ctx context.Context, in *struct {
			Body struct {
				SiteSettingsDTO
				Version int32 `json:"version"`
			}
		}) (*versionOutput, error) {
			return newVersion(h.svc.SaveSiteSettings(ctx, actor(ctx), in.Body.Version, service.SiteSettings(in.Body.SiteSettingsDTO)))
		})

	register(api, operation(http.MethodPut, "/api/admin/settings/litepay", "saveLitePaySettings", "保存 LitePay 收款设置", tagSettings),
		func(ctx context.Context, in *struct {
			Body struct {
				LitePaySettingsDTO
				Version int32     `json:"version"`
				Token   secretDTO `json:"token,omitempty" doc:"接口令牌；修改网关地址时必须重新填写"`
			}
		}) (*versionOutput, error) {
			return newVersion(h.svc.SaveLitePaySettings(ctx, actor(ctx), in.Body.Version, service.LitePaySettings(in.Body.LitePaySettingsDTO), in.Body.Token.input()))
		})

	register(api, operation(http.MethodPut, "/api/admin/settings/smtp", "saveSMTPSettings", "保存邮件设置", tagSettings),
		func(ctx context.Context, in *struct {
			Body struct {
				SMTPSettingsDTO
				Version  int32     `json:"version"`
				Password secretDTO `json:"password,omitempty"`
			}
		}) (*versionOutput, error) {
			return newVersion(h.svc.SaveSMTPSettings(ctx, actor(ctx), in.Body.Version, service.SMTPSettings(in.Body.SMTPSettingsDTO), in.Body.Password.input()))
		})

	register(api, operation(http.MethodPut, "/api/admin/settings/turnstile", "saveTurnstileSettings", "保存人机验证设置", tagSettings),
		func(ctx context.Context, in *struct {
			Body struct {
				TurnstileSettingsDTO
				Version int32     `json:"version"`
				Secret  secretDTO `json:"secret,omitempty"`
			}
		}) (*versionOutput, error) {
			return newVersion(h.svc.SaveTurnstileSettings(ctx, actor(ctx), in.Body.Version, service.TurnstileSettings(in.Body.TurnstileSettingsDTO), in.Body.Secret.input()))
		})

	register(api, operation(http.MethodPut, "/api/admin/settings/telegram", "saveTelegramSettings", "保存 Telegram 告警设置", tagSettings),
		func(ctx context.Context, in *struct {
			Body struct {
				TelegramSettingsDTO
				Version  int32     `json:"version"`
				BotToken secretDTO `json:"botToken,omitempty"`
			}
		}) (*versionOutput, error) {
			return newVersion(h.svc.SaveTelegramSettings(ctx, actor(ctx), in.Body.Version, service.TelegramSettings(in.Body.TelegramSettingsDTO), in.Body.BotToken.input()))
		})

	register(api, operation(http.MethodPost, "/api/admin/settings/smtp/test", "sendTestEmail", "发送测试邮件", tagSettings),
		func(ctx context.Context, in *struct {
			Body struct {
				To string `json:"to"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.SendTestEmail(ctx, actor(ctx), in.Body.To)
		})

	register(api, operation(http.MethodPost, "/api/admin/settings/telegram/test", "sendTestTelegram", "发送测试告警", tagSettings),
		func(ctx context.Context, _ *empty) (*okOutput, error) {
			return ok(), h.svc.SendTestTelegram(ctx, actor(ctx))
		})
}
