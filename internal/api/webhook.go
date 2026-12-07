package api

import (
	"io"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"

	"liteshop/internal/domain"
	"liteshop/internal/payment"
)

// webhook 接收支付网关回调。协议要求纯文本应答：success 表示已处理，其它一律视为失败并重推。
func (h *handlers) webhook(w http.ResponseWriter, r *http.Request) {
	reply := func(status int, text string) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, text)
	}
	if err := h.svc.AllowWebhook(r.Context(), clientIP(r.Context())); err != nil {
		reply(http.StatusTooManyRequests, "fail")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, payment.MaxBodyBytes))
	if err != nil {
		reply(http.StatusRequestEntityTooLarge, "fail")
		return
	}
	acknowledged, err := h.svc.HandleWebhook(r.Context(), payment.Channel(chi.URLParam(r, "channel")), body)
	switch {
	case isCode(err, domain.CodeNotFound):
		reply(http.StatusNotFound, "fail")
	case err != nil:
		slog.ErrorContext(r.Context(), "处理支付回调失败", "error", err)
		reply(http.StatusInternalServerError, "fail")
	case acknowledged:
		reply(http.StatusOK, "success")
	default:
		reply(http.StatusBadRequest, "fail")
	}
}
