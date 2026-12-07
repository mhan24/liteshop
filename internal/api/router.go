// Package api 组装 HTTP 路由：安全响应头、健康检查、API 与双 SPA 托管。
package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"liteshop/internal/service"
)

// HealthChecker 报告依赖（数据库）是否可用。
type HealthChecker func(ctx context.Context) error

// Options 是路由依赖。
type Options struct {
	AdminPath string
	// SPA 托管两个前端；开发构建传入 web.NotEmbedded()。
	SPA    http.Handler
	Health HealthChecker
	// Service 提供全部业务接口；为 nil 时只挂载健康检查与 SPA（用于路由层自身的测试）。
	Service *service.Service
	// SecureCookies 为 true 时会话 Cookie 带 Secure 属性（SITE_URL 为 https 时开启）。
	SecureCookies bool
}

// NewRouter 返回完整的 HTTP 处理器。
func NewRouter(opts Options) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Recoverer)
	r.Use(securityHeaders)

	r.Get("/api/health", healthHandler(opts.Health))
	if opts.Service != nil {
		r.Group(func(r chi.Router) { mount(r, opts) })
	}

	// 未匹配的 /api 路径返回 JSON 404，绝不回退到 SPA 入口页。
	r.HandleFunc("/api", apiNotFound)
	r.HandleFunc("/api/*", apiNotFound)

	r.NotFound(opts.SPA.ServeHTTP)
	r.MethodNotAllowed(opts.SPA.ServeHTTP)
	return r
}

// contentSecurityPolicy 只放行同源资源与 Cloudflare Turnstile。
// style-src 需要 'unsafe-inline'：Radix 与 Sonner 通过内联样式定位浮层。
// img-src 放行任意 https：商品图片是店主填写的外链（服务端已限制为 https）。
const contentSecurityPolicy = "default-src 'self'; " +
	"script-src 'self' https://challenges.cloudflare.com; " +
	"frame-src https://challenges.cloudflare.com; " +
	"style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: https:; " +
	"font-src 'self'; " +
	"connect-src 'self'; " +
	"object-src 'none'; " +
	"base-uri 'self'; " +
	"form-action 'self'; " +
	"frame-ancestors 'none'"

// securityHeaders 是安全响应头的唯一归属；反向代理只负责 TLS 与 HSTS。
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("X-Robots-Tag", "noindex, nofollow")
		}
		next.ServeHTTP(w, r)
	})
}

func healthHandler(check HealthChecker) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		status, body := http.StatusOK, map[string]string{"status": "ok"}
		if check != nil {
			ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
			defer cancel()
			if err := check(ctx); err != nil {
				// 不向公网暴露具体的数据库错误。
				status, body = http.StatusServiceUnavailable, map[string]string{"status": "unavailable"}
			}
		}
		writeJSON(w, status, body)
	}
}

func apiNotFound(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(map[string]any{"title": "Not Found", "status": http.StatusNotFound, "detail": "接口不存在"})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
