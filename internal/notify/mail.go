package notify

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/textproto"
	"regexp"
	"strings"
	"sync"
	"time"

	gomail "github.com/wneessen/go-mail"

	"liteshop/internal/netguard"
)

// SMTPConfig 是发信通道配置。
type SMTPConfig struct {
	Host string
	Port int
	// ImplicitTLS 表示连接即 TLS（通常是 465 端口）；否则使用 STARTTLS。
	ImplicitTLS bool
	Username    string
	Password    string
	// From 是发件人，可带显示名：`LiteShop <no-reply@example.com>`。
	From string
}

// Email 是一封纯文本邮件。
type Email struct {
	To      string
	Subject string
	Text    string
}

var mailboxPattern = regexp.MustCompile(`^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$`)

// ValidSender 报告 from 是否是单个合法的发件地址（可带显示名）。
func ValidSender(from string) bool {
	if strings.ContainsAny(from, "\r\n") {
		return false
	}
	addr, err := mail.ParseAddress(from)
	return err == nil && mailboxPattern.MatchString(addr.Address)
}

// ValidRecipient 报告 to 是否是不带显示名的合法邮箱地址。
func ValidRecipient(to string) bool {
	return len(to) <= 254 && !strings.ContainsAny(to, "\r\n") && mailboxPattern.MatchString(to)
}

// Ready 报告配置是否完整到可以尝试发信。
func (c SMTPConfig) Ready() bool {
	return c.Host != "" && c.Port > 0 && c.Port < 65536 && ValidSender(c.From) && (c.Username == "" || c.Password != "")
}

const (
	smtpTimeout = 15 * time.Second
	// 连接空闲超过这个时间就主动关闭，避免占着对端的会话配额。
	smtpIdleTimeout = 20 * time.Second
)

// Mailer 通过 SMTP 发信，并在连续投递之间复用同一条已认证的连接。
//
// 交付邮件常常成批出现（一次补货后多个订单同时完成）。每封邮件都重新握手、
// 认证会触发服务商的连接频率限制；复用连接则一次认证发完整批。
// Mailer 并发安全：同一时刻只有一封邮件占用连接。
type Mailer struct {
	policy netguard.Policy

	mu     sync.Mutex
	client *gomail.Client
	key    SMTPConfig // 当前连接对应的配置；配置变化时重连
	idle   *time.Timer
	dials  int // 累计建立连接次数（供测试观察复用效果）
}

// NewMailer 创建发信器。SMTP 中继常部署在内网，因此允许内网地址。
func NewMailer() *Mailer { return &Mailer{policy: netguard.AllowPrivate} }

// Send 发送一封邮件。失败时返回 *Failure。
func (m *Mailer) Send(ctx context.Context, cfg SMTPConfig, email Email) error {
	if !cfg.Ready() {
		return misconfigured("SMTP 未启用或配置不完整")
	}
	if !ValidRecipient(email.To) {
		return permanent("收件邮箱地址无效")
	}
	if strings.TrimSpace(email.Text) == "" {
		return permanent("邮件正文为空")
	}

	msg := gomail.NewMsg(gomail.WithNoDefaultUserAgent())
	if err := msg.From(cfg.From); err != nil {
		return misconfigured("发件地址无效")
	}
	if err := msg.To(email.To); err != nil {
		return permanent("收件邮箱地址无效")
	}
	msg.Subject(email.Subject)
	msg.SetBodyString(gomail.TypeTextPlain, email.Text)

	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopIdleTimer()

	client, err := m.connection(ctx, cfg)
	if err != nil {
		return classifyDialError(err, cfg)
	}
	if err := client.Send(msg); err != nil {
		// 出错后连接状态不可知（可能半途断开），丢弃并让下一封重新建立。
		m.closeLocked()
		return classifySendError(err, cfg)
	}
	// 清掉会话状态，连接留给下一封。
	if err := client.Reset(); err != nil {
		m.closeLocked()
	} else {
		m.idle = time.AfterFunc(smtpIdleTimeout, m.closeIdle)
	}
	return nil
}

// Close 关闭复用中的连接；进程退出前调用。
func (m *Mailer) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopIdleTimer()
	m.closeLocked()
}

func (m *Mailer) connection(ctx context.Context, cfg SMTPConfig) (*gomail.Client, error) {
	if m.client != nil && m.key == cfg {
		return m.client, nil
	}
	m.closeLocked()

	opts := []gomail.Option{
		gomail.WithPort(cfg.Port),
		gomail.WithTimeout(smtpTimeout),
		gomail.WithDialContextFunc(netguard.Dialer(m.policy).DialContext),
	}
	switch {
	case cfg.ImplicitTLS:
		opts = append(opts, gomail.WithSSL())
	case cfg.Username != "":
		// 要发送凭据就必须先升级到 TLS，绝不在明文连接上认证。
		opts = append(opts, gomail.WithTLSPolicy(gomail.TLSMandatory))
	default:
		opts = append(opts, gomail.WithTLSPolicy(gomail.TLSOpportunistic))
	}
	if cfg.Username != "" {
		opts = append(opts, gomail.WithSMTPAuth(gomail.SMTPAuthAutoDiscover), gomail.WithUsername(cfg.Username), gomail.WithPassword(cfg.Password))
	}
	client, err := gomail.NewClient(cfg.Host, opts...)
	if err != nil {
		return nil, err
	}
	dialCtx, cancel := context.WithTimeout(ctx, smtpTimeout)
	defer cancel()
	if err := client.DialWithContext(dialCtx); err != nil {
		return nil, err
	}
	m.client, m.key = client, cfg
	m.dials++
	return client, nil
}

func (m *Mailer) closeIdle() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closeLocked()
}

func (m *Mailer) closeLocked() {
	if m.client != nil {
		_ = m.client.Close()
		m.client = nil
	}
}

func (m *Mailer) stopIdleTimer() {
	if m.idle != nil {
		m.idle.Stop()
		m.idle = nil
	}
}

// smtpCode 从错误链里取出 SMTP 应答码与文本。
func smtpCode(err error) (int, string) {
	var sendErr *gomail.SendError
	if errors.As(err, &sendErr) && sendErr.ErrorCode() != 0 {
		return sendErr.ErrorCode(), sendErr.Error()
	}
	var proto *textproto.Error
	if errors.As(err, &proto) {
		return proto.Code, proto.Msg
	}
	return 0, err.Error()
}

func classifyDialError(err error, cfg SMTPConfig) *Failure {
	if errors.Is(err, netguard.ErrBlockedAddress) {
		return misconfigured("SMTP 服务器地址不允许访问")
	}
	code, text := smtpCode(err)
	lower := strings.ToLower(text)
	switch {
	case code == 535 || code == 534 || code == 530 || code == 538 || strings.Contains(lower, "auth"):
		return misconfigured("SMTP 认证失败，请核对邮件服务器凭据及连接设置")
	case strings.Contains(lower, "starttls") || strings.Contains(lower, "tls") || strings.Contains(lower, "certificate"):
		return misconfigured("无法与 SMTP 服务器建立加密连接，请核对端口与加密方式")
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
		return misconfigured("找不到 SMTP 服务器，请核对主机名")
	}
	if code >= 500 {
		return misconfigured("SMTP 服务器拒绝建立邮件会话，请核对邮件服务器和连接设置")
	}
	return transient("无法连接 SMTP 服务，稍后自动重试")
}

var senderRejected = regexp.MustCompile(`\b[45]\.1\.[78]\b`)

func classifySendError(err error, cfg SMTPConfig) *Failure {
	code, text := smtpCode(err)
	detail := diagnostic(redact(text, cfg.Password), 300)

	var sendErr *gomail.SendError
	reason := gomail.SendErrReason(-1)
	if errors.As(err, &sendErr) {
		reason = sendErr.Reason
	}
	switch {
	case code == 530 || code == 535:
		return misconfigured("SMTP 认证失败，请核对邮件服务器凭据及连接设置")
	case reason == gomail.ErrSMTPMailFrom && (senderRejected.MatchString(text) || code >= 500):
		return misconfigured("SMTP 拒绝发件地址，请核对发件邮箱及其域名")
	case code == 421 || (code >= 400 && code < 500):
		// 421 与其它 4xx 都是对端明确的「稍后再试」，只影响当前这封。
		return transient(fmt.Sprintf("SMTP 暂时无法接收这封邮件（%d），稍后自动重试", code))
	case code >= 500:
		return permanent("SMTP 拒收：" + detail)
	}
	// 没有应答码：连接中断或超时，结果未知，按临时故障重试。
	return transient("SMTP 连接中断，稍后自动重试")
}
