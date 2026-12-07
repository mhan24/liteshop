package ratelimit

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"liteshop/internal/testutil"
)

func TestMain(m *testing.M) { testutil.Main(m) }

var loginByIP = Rule{Namespace: NamespaceLogin, Name: "ip", Limit: 3, Window: time.Hour}

func TestAllowUpToLimitThenReject(t *testing.T) {
	l := New(testutil.NewDB(t))
	ctx := context.Background()
	for i := 1; i <= 3; i++ {
		d, err := l.Allow(ctx, loginByIP, "203.0.113.7")
		if err != nil || !d.Allowed || d.Remaining != 3-i {
			t.Fatalf("第 %d 次应放行且剩余 %d: %+v %v", i, 3-i, d, err)
		}
	}
	d, err := l.Allow(ctx, loginByIP, "203.0.113.7")
	if err != nil || d.Allowed {
		t.Fatalf("第 4 次应被拒绝: %+v %v", d, err)
	}
	if d.RetryAfter < time.Second || d.RetryAfter > time.Hour {
		t.Errorf("RetryAfter 应落在窗口内，得到 %v", d.RetryAfter)
	}
	// 另一个 key 不受影响。
	if d, _ := l.Allow(ctx, loginByIP, "203.0.113.8"); !d.Allowed {
		t.Error("不同 key 应各自计数")
	}
}

func TestNamespacesAndRulesAreIsolated(t *testing.T) {
	l := New(testutil.NewDB(t))
	ctx := context.Background()
	public := Rule{Namespace: NamespacePublic, Name: "ip", Limit: 1, Window: time.Hour}
	webhook := Rule{Namespace: NamespaceWebhook, Name: "ip", Limit: 1, Window: time.Hour}
	publicByEmail := Rule{Namespace: NamespacePublic, Name: "email", Limit: 1, Window: time.Hour}

	// 公共扫描把 public 配额打满。
	l.Allow(ctx, public, "198.51.100.1")
	if d, _ := l.Allow(ctx, public, "198.51.100.1"); d.Allowed {
		t.Fatal("public 配额应已耗尽")
	}
	// 同一来源的支付回调仍然放行。
	if d, _ := l.Allow(ctx, webhook, "198.51.100.1"); !d.Allowed {
		t.Error("webhook 命名空间不应被 public 流量挤占")
	}
	// 同命名空间下不同规则名也各自计数。
	if d, _ := l.Allow(ctx, publicByEmail, "198.51.100.1"); !d.Allowed {
		t.Error("不同规则应各自计数")
	}
}

func TestWindowRollsOver(t *testing.T) {
	l := New(testutil.NewDB(t))
	ctx := context.Background()
	rule := Rule{Namespace: NamespacePublic, Name: "burst", Limit: 1, Window: time.Second}
	if d, _ := l.Allow(ctx, rule, "k"); !d.Allowed {
		t.Fatal("首次应放行")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		d, err := l.Allow(ctx, rule, "k")
		if err != nil {
			t.Fatal(err)
		}
		if d.Allowed {
			return // 进入了新窗口
		}
		if time.Now().After(deadline) {
			t.Fatal("窗口结束后应重新放行")
		}
		time.Sleep(d.RetryAfter / 4)
	}
}

func TestResetClearsCounter(t *testing.T) {
	l := New(testutil.NewDB(t))
	ctx := context.Background()
	rule := Rule{Namespace: NamespaceLogin, Name: "account", Limit: 1, Window: time.Hour}
	l.Allow(ctx, rule, "owner")
	if d, _ := l.Allow(ctx, rule, "owner"); d.Allowed {
		t.Fatal("应已被限流")
	}
	if err := l.Reset(ctx, rule, "owner"); err != nil {
		t.Fatal(err)
	}
	if d, _ := l.Allow(ctx, rule, "owner"); !d.Allowed {
		t.Error("重置后应重新放行")
	}
}

func TestConcurrentHitsNeverExceedLimit(t *testing.T) {
	l := New(testutil.NewDB(t))
	rule := Rule{Namespace: NamespacePublic, Name: "concurrent", Limit: 10, Window: time.Hour}
	var allowed atomic.Int32
	var wg sync.WaitGroup
	for range 50 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d, err := l.Allow(context.Background(), rule, "same")
			if err != nil {
				t.Error(err)
			}
			if d.Allowed {
				allowed.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := allowed.Load(); got != 10 {
		t.Errorf("并发 50 次应恰好放行 10 次，实际 %d", got)
	}
}

func TestKeysAreNotStoredInPlaintext(t *testing.T) {
	pool := testutil.NewDB(t)
	l := New(pool)
	l.Allow(context.Background(), loginByIP, "buyer@example.com")
	var key string
	if err := pool.QueryRow(context.Background(), `SELECT bucket_key FROM rate_limits`).Scan(&key); err != nil {
		t.Fatal(err)
	}
	if key == "" || len(key) > 64 || key == "buyer@example.com" || containsFold(key, "example.com") {
		t.Errorf("限流表不应保存原始 key: %q", key)
	}
}

func containsFold(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
