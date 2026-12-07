// Package netguard 提供带 SSRF 防护的出站 HTTP 客户端与 URL 校验。
//
// 后台可配置的外部地址（支付网关、SMTP）和固定的第三方接口（Telegram、Turnstile）
// 都从这里出站：校验发生在连接建立时、针对实际解析出的 IP，
// 因此 DNS 重绑定和跳转都绕不过去。
package netguard

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// Policy 决定允许连接哪些地址。
type Policy int

const (
	// PublicOnly 只允许公网地址，用于固定的第三方接口。
	PublicOnly Policy = iota
	// AllowPrivate 额外允许回环与内网地址，用于运营者自行部署在同一内网的服务
	// （如同机的 LitePay 网关、内网 SMTP 中继）。云元数据与链路本地地址仍被拒绝。
	AllowPrivate
)

// ErrBlockedAddress 表示目标地址被出站策略拒绝。
var ErrBlockedAddress = errors.New("目标地址不允许访问")

var (
	// 任何策略下都拒绝：链路本地（含 169.254.169.254 云元数据）、阿里云元数据、
	// 未指定地址、组播与广播。
	alwaysBlocked = mustPrefixes(
		"0.0.0.0/8", "169.254.0.0/16", "100.100.100.200/32", "224.0.0.0/4", "240.0.0.0/4",
		"::/128", "fe80::/10", "ff00::/8",
	)
	// PublicOnly 下额外拒绝：回环、RFC1918、CGNAT、ULA 及各类保留段。
	privateRanges = mustPrefixes(
		"127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
		"192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
		"::1/128", "fc00::/7", "2001:db8::/32", "64:ff9b::/96",
	)
)

func mustPrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(cidrs))
	for i, c := range cidrs {
		out[i] = netip.MustParsePrefix(c)
	}
	return out
}

// Allowed 报告 addr 在给定策略下是否可连接。
func Allowed(addr netip.Addr, policy Policy) bool {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return false
	}
	for _, p := range alwaysBlocked {
		if p.Contains(addr) {
			return false
		}
	}
	if policy == AllowPrivate {
		return true
	}
	for _, p := range privateRanges {
		if p.Contains(addr) {
			return false
		}
	}
	return true
}

// control 在 connect(2) 之前检查实际要连接的 IP。
func control(policy Policy) func(network, address string, _ syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(address)
		if err != nil {
			return fmt.Errorf("%w: %s", ErrBlockedAddress, address)
		}
		if !Allowed(ap.Addr(), policy) {
			return fmt.Errorf("%w: %s", ErrBlockedAddress, ap.Addr())
		}
		return nil
	}
}

// Dialer 返回按策略过滤目标地址的拨号器（SMTP 等非 HTTP 协议也使用它）。
func Dialer(policy Policy) *net.Dialer {
	return &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second, Control: control(policy)}
}

// NewClient 返回出站 HTTP 客户端：按策略过滤地址、不跟随跳转、不读取代理环境变量。
func NewClient(policy Policy, timeout time.Duration) *http.Client {
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           Dialer(policy).DialContext,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: timeout,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       60 * time.Second,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		// 第三方接口都不应跳转；跟随跳转会让响应方把请求（含签名）引向别处。
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// NormalizeHTTPURL 校验外部 http(s) 绝对地址：拒绝内嵌账号、控制字符，
// 以及字面量就是被禁地址的主机。返回规范化后的 URL。
func NormalizeHTTPURL(raw string, policy Policy) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("地址为空")
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return nil, errors.New("地址含控制字符")
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return nil, errors.New("不是有效的绝对地址")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("只支持 http 或 https")
	}
	if u.User != nil {
		return nil, errors.New("地址不能内嵌账号密码")
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "metadata.google.internal" || host == "instance-data.ec2.internal" {
		return nil, ErrBlockedAddress
	}
	if addr, err := netip.ParseAddr(host); err == nil && !Allowed(addr, policy) {
		return nil, ErrBlockedAddress
	}
	return u, nil
}

// NormalizeOrigin 校验只含协议与主机的根地址（不带路径、查询与片段），
// 返回不带结尾斜杠的 origin。接口端点都从根地址拼接，多余的部分会改变请求目标。
func NormalizeOrigin(raw string, policy Policy) (string, error) {
	u, err := NormalizeHTTPURL(raw, policy)
	if err != nil {
		return "", err
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return "", errors.New("只能填写根地址，不能带路径或参数")
	}
	return u.Scheme + "://" + strings.ToLower(u.Host), nil
}
