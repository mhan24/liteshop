// Package notify 负责所有出站通知：SMTP 邮件、Telegram 告警与 Turnstile 人机校验。
//
// 这里只做「发出去并如实报告结果」。是否重试、何时重试由 internal/worker
// 根据 Failure.Kind 决定。
package notify

import (
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

// FailureKind 把投递失败分成三类，对应三种不同的重试策略。
type FailureKind int

const (
	// Permanent：这一条消息本身投不出去（收件地址被拒、内容非法），重试无意义。
	Permanent FailureKind = iota
	// Transient：对端暂时不可用（连接失败、4xx、限流），稍后原样重试即可。
	Transient
	// Misconfigured：通道配置有误（未启用、认证失败、发件人被拒、目标聊天不存在），
	// 需要运营修正设置；在那之前同一通道的所有消息都会失败。
	Misconfigured
)

// Failure 是投递失败。Message 面向运营展示，不含密钥。
type Failure struct {
	Kind    FailureKind
	Message string
	// RetryAfter 是对端要求的最短等待时间（如 Telegram 429），未指定为 0。
	RetryAfter time.Duration
}

func (f *Failure) Error() string { return f.Message }

// AsFailure 取出错误链中的 Failure；其他错误视为可重试的临时故障。
func AsFailure(err error) *Failure {
	var f *Failure
	if errors.As(err, &f) {
		return f
	}
	return &Failure{Kind: Transient, Message: diagnostic(err.Error(), 300)}
}

func permanent(msg string) *Failure     { return &Failure{Kind: Permanent, Message: msg} }
func transient(msg string) *Failure     { return &Failure{Kind: Transient, Message: msg} }
func misconfigured(msg string) *Failure { return &Failure{Kind: Misconfigured, Message: msg} }

// diagnostic 把第三方返回的文本整理成可入库、可展示的诊断信息：
// 去掉零字节与非法 UTF-8，并按字符边界截断。
func diagnostic(s string, limit int) string {
	s = strings.ToValidUTF8(strings.ReplaceAll(s, "\x00", ""), "�")
	if len(s) <= limit {
		return s
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

// redact 从诊断文本中抹掉密钥。
func redact(s string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			s = strings.ReplaceAll(s, secret, "***")
		}
	}
	return s
}
