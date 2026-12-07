package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"liteshop/internal/domain"
)

// Problem 是所有接口统一的错误响应体。前端按 code 分支，message 可直接展示给用户。
type Problem struct {
	status int

	// Code 是稳定的错误码（见 internal/domain 的 Code 常量；另有 INTERNAL 表示服务端故障）。
	Code string `json:"code" example:"OUT_OF_STOCK"`
	// Message 是面向用户的中文说明。
	Message string `json:"message"`
	// Fields 是字段级错误（字段名 → 说明），仅 INVALID_INPUT 可能携带。
	Fields map[string]string `json:"fields,omitempty"`
	// Meta 是错误的附加信息，如 PRICE_CHANGED 的 skuId、RECEIPT_UNAVAILABLE 的 orderNo。
	Meta map[string]string `json:"meta,omitempty"`
	// RetryAfterSeconds 仅 RATE_LIMITED 携带。
	RetryAfterSeconds int `json:"retryAfterSeconds,omitempty"`
}

func (p *Problem) Error() string  { return p.Code + ": " + p.Message }
func (p *Problem) GetStatus() int { return p.status }

const codeInternal = "INTERNAL"

func statusFor(code domain.Code) int {
	switch code {
	case domain.CodeInvalidInput:
		return http.StatusUnprocessableEntity
	case domain.CodeNotFound:
		return http.StatusNotFound
	case domain.CodeUnauthenticated:
		return http.StatusUnauthorized
	case domain.CodeForbidden, domain.CodeVerificationFailed:
		return http.StatusForbidden
	case domain.CodeRateLimited:
		return http.StatusTooManyRequests
	case domain.CodePaymentUnavailable, domain.CodeUnavailable:
		return http.StatusServiceUnavailable
	default:
		// 其余都是「请求本身没错，但与当前状态冲突」。
		return http.StatusConflict
	}
}

func problemFor(e *domain.Error) *Problem {
	return &Problem{
		status: statusFor(e.Code), Code: string(e.Code), Message: e.Message,
		Fields: e.Fields, Meta: e.Meta, RetryAfterSeconds: e.RetryAfterSeconds,
	}
}

// fail 把 service 返回的错误转成 HTTP 响应。非领域错误一律记日志并回 500，不向客户端透露细节。
func fail(ctx context.Context, err error) error {
	var de *domain.Error
	if errors.As(err, &de) {
		p := problemFor(de)
		if de.Code == domain.CodeRateLimited && de.RetryAfterSeconds > 0 {
			return huma.ErrorWithHeaders(p, http.Header{"Retry-After": {strconv.Itoa(de.RetryAfterSeconds)}})
		}
		return p
	}
	if errors.Is(err, context.Canceled) {
		// 客户端断开连接；没有人会读这个响应。
		return &Problem{status: 499, Code: codeInternal, Message: "请求已取消"}
	}
	slog.ErrorContext(ctx, "接口内部错误", "error", err)
	return &Problem{status: http.StatusInternalServerError, Code: codeInternal, Message: "服务器开小差了，请稍后再试"}
}

func init() {
	// Huma 自己产生的错误（请求体解析、参数校验、不支持的格式等）也用同一种响应体。
	huma.NewError = func(status int, msg string, errs ...error) huma.StatusError {
		p := &Problem{status: status, Message: msg}
		switch {
		case status == http.StatusUnprocessableEntity || status == http.StatusBadRequest:
			p.Code, p.Message = string(domain.CodeInvalidInput), "请求内容不合法"
		case status == http.StatusNotFound:
			p.Code = string(domain.CodeNotFound)
		case status == http.StatusRequestEntityTooLarge:
			p.Code, p.Message = string(domain.CodeInvalidInput), "提交的内容过大"
		case status >= 500:
			p.Code, p.Message = codeInternal, "服务器开小差了，请稍后再试"
		default:
			p.Code = string(domain.CodeInvalidInput)
		}
		for _, err := range errs {
			var detailer huma.ErrorDetailer
			if !errors.As(err, &detailer) {
				continue
			}
			detail := detailer.ErrorDetail()
			if detail == nil || detail.Location == "" {
				continue
			}
			if p.Fields == nil {
				p.Fields = map[string]string{}
			}
			p.Fields[strings.TrimPrefix(detail.Location, "body.")] = detail.Message
		}
		return p
	}
}

func writeProblem(w http.ResponseWriter, p *Problem) {
	w.Header().Set("Cache-Control", "no-store")
	if p.RetryAfterSeconds > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(p.RetryAfterSeconds))
	}
	writeJSON(w, p.status, p)
}

// writeError 供 chi 中间件（不经过 Huma）输出同样格式的错误。
func writeError(w http.ResponseWriter, r *http.Request, err error) {
	var de *domain.Error
	if errors.As(err, &de) {
		writeProblem(w, problemFor(de))
		return
	}
	slog.ErrorContext(r.Context(), "接口内部错误", "error", err)
	writeProblem(w, &Problem{status: http.StatusInternalServerError, Code: codeInternal, Message: "服务器开小差了，请稍后再试"})
}
