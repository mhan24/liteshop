package api

import (
	"context"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"liteshop/internal/domain"
	"liteshop/internal/service"
)

const (
	adminCookie = "ls_admin"
	buyerCookie = "ls_buyer"
	csrfHeader  = "X-CSRF-Token"

	adminCookieTTL = 8 * time.Hour
	buyerCookieTTL = 14 * 24 * time.Hour
)

type ctxKey int

const (
	keyClientIP ctxKey = iota
	keyActor
	keyAdminToken
	keyBuyer
	keyBuyerToken
)

func clientIP(ctx context.Context) string {
	ip, _ := ctx.Value(keyClientIP).(string)
	return ip
}

// actor 返回已登录的运营身份；只在后台路由（已过 requireAdmin）里调用。
func actor(ctx context.Context) domain.Actor {
	a, _ := ctx.Value(keyActor).(domain.Actor)
	return a
}

func adminToken(ctx context.Context) string {
	t, _ := ctx.Value(keyAdminToken).(string)
	return t
}

// buyer 返回已登录的买家；游客时 ok 为 false。
func buyer(ctx context.Context) (service.Buyer, bool) {
	b, ok := ctx.Value(keyBuyer).(service.Buyer)
	return b, ok
}

func buyerToken(ctx context.Context) string {
	t, _ := ctx.Value(keyBuyerToken).(string)
	return t
}

// resolveClientIP 取得真实来源地址。
//
// 只有当直连对端是回环或内网地址（即本机 / 同一容器网络里的反向代理）时才信任
// X-Forwarded-For，并且只取最右一跳——那是受信代理亲眼看到的对端，客户端无法伪造。
// 直接暴露在公网时该头被忽略。
func resolveClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	peer = peer.Unmap()
	if peer.IsLoopback() || peer.IsPrivate() {
		forwarded := r.Header.Values("X-Forwarded-For")
		if len(forwarded) > 0 {
			hops := strings.Split(forwarded[len(forwarded)-1], ",")
			if addr, err := netip.ParseAddr(strings.TrimSpace(hops[len(hops)-1])); err == nil {
				return addr.Unmap().String()
			}
		}
	}
	return peer.String()
}

func isMutation(method string) bool {
	return method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions
}

// apiBase 是所有 /api 请求的公共处理：来源地址、禁止缓存、只接受 JSON 请求体。
func apiBase(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		// 要求 JSON 的 Content-Type：浏览器的跨站表单提交发不出这种请求（会先触发 CORS 预检），
		// 这是 CSRF 令牌之外的第二道防线。支付回调由网关服务器发起，不在此列。
		if isMutation(r.Method) && r.ContentLength != 0 && !strings.HasPrefix(r.URL.Path, "/api/webhooks/") {
			mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || mediaType != "application/json" {
				writeProblem(w, &Problem{status: http.StatusUnsupportedMediaType, Code: string(domain.CodeInvalidInput), Message: "请求体必须是 JSON"})
				return
			}
		}
		ctx := context.WithValue(r.Context(), keyClientIP, resolveClientIP(r))
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func csrfFailed(w http.ResponseWriter) {
	writeProblem(w, &Problem{status: http.StatusForbidden, Code: string(domain.CodeForbidden), Message: "页面已过期，请刷新后重试"})
}

// requireAdmin 保护后台接口：必须有有效会话；写操作还必须带与会话匹配的 CSRF 令牌。
func requireAdmin(svc *service.Service) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			token := ""
			if c, err := r.Cookie(adminCookie); err == nil {
				token = c.Value
			}
			a, err := svc.AdminBySession(r.Context(), token, clientIP(r.Context()))
			if err != nil {
				writeError(w, r, err)
				return
			}
			if isMutation(r.Method) && !svc.VerifyAdminCSRF(token, r.Header.Get(csrfHeader)) {
				csrfFailed(w)
				return
			}
			ctx := context.WithValue(r.Context(), keyActor, a)
			ctx = context.WithValue(ctx, keyAdminToken, token)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// optionalBuyer 识别买家会话。没有会话或会话失效时按游客处理；
// 带着有效会话的写操作必须带 CSRF 令牌（登录、注册等身份接口除外，它们不依赖已有身份）。
func optionalBuyer(svc *service.Service) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := r.Cookie(buyerCookie)
			if err != nil || c.Value == "" {
				next.ServeHTTP(w, r)
				return
			}
			b, err := svc.BuyerBySession(r.Context(), c.Value)
			if err != nil {
				if !isCode(err, domain.CodeUnauthenticated) {
					writeError(w, r, err)
					return
				}
				next.ServeHTTP(w, r)
				return
			}
			if isMutation(r.Method) && !strings.HasPrefix(r.URL.Path, "/api/shop/auth/") &&
				!svc.VerifyBuyerCSRF(c.Value, r.Header.Get(csrfHeader)) {
				csrfFailed(w)
				return
			}
			ctx := context.WithValue(r.Context(), keyBuyer, b)
			ctx = context.WithValue(ctx, keyBuyerToken, c.Value)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

func isCode(err error, code domain.Code) bool {
	de, ok := err.(*domain.Error)
	return ok && de.Code == code
}

// sessionCookies 生成会话 Cookie。
type sessionCookies struct {
	secure bool
}

func (c sessionCookies) admin(token string) http.Cookie {
	return http.Cookie{
		Name: adminCookie, Value: token, Path: "/api/admin", HttpOnly: true, Secure: c.secure,
		SameSite: http.SameSiteStrictMode, MaxAge: int(adminCookieTTL / time.Second),
	}
}

func (c sessionCookies) clearAdmin() http.Cookie {
	return http.Cookie{Name: adminCookie, Path: "/api/admin", HttpOnly: true, Secure: c.secure, SameSite: http.SameSiteStrictMode, MaxAge: -1}
}

func (c sessionCookies) buyer(token string) http.Cookie {
	return http.Cookie{
		Name: buyerCookie, Value: token, Path: "/api/shop", HttpOnly: true, Secure: c.secure,
		SameSite: http.SameSiteLaxMode, MaxAge: int(buyerCookieTTL / time.Second),
	}
}

func (c sessionCookies) clearBuyer() http.Cookie {
	return http.Cookie{Name: buyerCookie, Path: "/api/shop", HttpOnly: true, Secure: c.secure, SameSite: http.SameSiteLaxMode, MaxAge: -1}
}
