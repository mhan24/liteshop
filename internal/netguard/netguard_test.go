package netguard

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"
)

func TestAllowed(t *testing.T) {
	cases := []struct {
		addr            string
		public, private bool
	}{
		{"8.8.8.8", true, true},
		{"2606:4700:4700::1111", true, true},
		{"127.0.0.1", false, true},
		{"10.1.2.3", false, true},
		{"172.20.0.5", false, true},
		{"192.168.1.1", false, true},
		{"100.64.0.1", false, true},
		{"::1", false, true},
		{"fd00::1", false, true},
		{"::ffff:10.0.0.1", false, true}, // IPv4 映射地址不能绕过检查
		{"169.254.169.254", false, false},
		{"::ffff:169.254.169.254", false, false},
		{"100.100.100.200", false, false},
		{"0.0.0.0", false, false},
		{"fe80::1", false, false},
		{"224.0.0.1", false, false},
		{"255.255.255.255", false, false},
	}
	for _, c := range cases {
		addr := netip.MustParseAddr(c.addr)
		if got := Allowed(addr, PublicOnly); got != c.public {
			t.Errorf("PublicOnly %s = %v", c.addr, got)
		}
		if got := Allowed(addr, AllowPrivate); got != c.private {
			t.Errorf("AllowPrivate %s = %v", c.addr, got)
		}
	}
}

func TestClientBlocksAtConnectTime(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) }))
	defer srv.Close()

	if _, err := NewClient(PublicOnly, 2*time.Second).Get(srv.URL); !errors.Is(err, ErrBlockedAddress) {
		t.Errorf("PublicOnly 应拒绝回环地址，得到 %v", err)
	}
	resp, err := NewClient(AllowPrivate, 2*time.Second).Get(srv.URL)
	if err != nil {
		t.Fatalf("AllowPrivate 应允许回环地址: %v", err)
	}
	resp.Body.Close()
}

func TestClientDoesNotFollowRedirects(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { t.Error("不应跟随跳转") }))
	defer target.Close()
	srv := httptest.NewServer(http.RedirectHandler(target.URL, http.StatusFound))
	defer srv.Close()

	resp, err := NewClient(AllowPrivate, 2*time.Second).Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		t.Errorf("应原样返回 302，得到 %d", resp.StatusCode)
	}
}

func TestNormalizeURL(t *testing.T) {
	for _, raw := range []string{"", "ftp://x", "javascript:alert(1)", "//x", "https://u:p@x.com", "https://x.com/\na", "http://169.254.169.254/latest", "http://metadata.google.internal/", "http://[fe80::1]/", "https://"} {
		if _, err := NormalizeHTTPURL(raw, AllowPrivate); err == nil {
			t.Errorf("%q 应被拒绝", raw)
		}
	}
	if _, err := NormalizeHTTPURL("http://127.0.0.1:8080/x", PublicOnly); err == nil {
		t.Error("PublicOnly 应拒绝回环字面量")
	}
	if _, err := NormalizeHTTPURL("http://litepay:8080/pay/1", AllowPrivate); err != nil {
		t.Errorf("内网主机名应被允许: %v", err)
	}

	origin, err := NormalizeOrigin(" https://Pay.Example.com/ ", PublicOnly)
	if err != nil || origin != "https://pay.example.com" {
		t.Errorf("origin = %q, %v", origin, err)
	}
	for _, raw := range []string{"https://pay.example.com/api", "https://pay.example.com/?a=1", "https://pay.example.com/#x", "https://pay.example.com?"} {
		if _, err := NormalizeOrigin(raw, PublicOnly); err == nil {
			t.Errorf("%q 不是根地址，应被拒绝", raw)
		}
	}
}
