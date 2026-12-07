package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testRouter(health HealthChecker) http.Handler {
	spa := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("spa")) })
	return NewRouter(Options{AdminPath: "/admin", SPA: spa, Health: health})
}

func do(h http.Handler, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return rec
}

func TestHealth(t *testing.T) {
	rec := do(testRouter(nil), http.MethodGet, "/api/health")
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" || !strings.Contains(rec.Body.String(), `"ok"`) {
		t.Fatalf("健康检查响应不符: %d %v %s", rec.Code, rec.Header(), rec.Body)
	}
	rec = do(testRouter(func(context.Context) error { return errors.New("pg: password=secret") }), http.MethodGet, "/api/health")
	if rec.Code != 503 || strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("依赖故障应返回 503 且不泄露细节: %d %s", rec.Code, rec.Body)
	}
}

func TestSecurityHeadersOnEveryResponse(t *testing.T) {
	for _, path := range []string{"/", "/admin", "/api/health", "/api/nope"} {
		h := do(testRouter(nil), http.MethodGet, path).Header()
		if h.Get("X-Frame-Options") != "DENY" || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("Referrer-Policy") == "" || h.Get("Permissions-Policy") == "" ||
			!strings.Contains(h.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Errorf("%s 缺少安全响应头: %v", path, h)
		}
	}
}

func TestUnknownAPIPathsNeverReachTheSPA(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		for _, path := range []string{"/api", "/api/nope", "/api/v1/shop/unknown"} {
			rec := do(testRouter(nil), method, path)
			if rec.Code != 404 || strings.Contains(rec.Body.String(), "spa") || !strings.Contains(rec.Header().Get("Content-Type"), "json") {
				t.Errorf("%s %s 应返回 JSON 404: %d %s", method, path, rec.Code, rec.Body)
			}
		}
	}
	if rec := do(testRouter(nil), http.MethodGet, "/products/x"); rec.Body.String() != "spa" {
		t.Errorf("非 API 路径应交给 SPA: %s", rec.Body)
	}
}
