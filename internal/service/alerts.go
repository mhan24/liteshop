package service

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/domain"
	"liteshop/internal/jobs"
)

// alertMaxAge 之后的告警不再发送：补发一天前的「待核实」只会制造噪音。
const alertMaxAge = 24 * time.Hour

// enqueueAlert 在业务事务内入队一条运营告警。是否真的发送由执行时的配置决定，
// 这样事务里不需要读取 Telegram 配置，停用告警也不影响业务路径。
func (s *Service) enqueueAlert(ctx context.Context, tx pgx.Tx, kind jobs.AlertKind, text string) error {
	return s.enqueue(ctx, tx, jobs.TelegramAlert{AlertKind: kind, Text: clip(text, 3500), CreatedAt: s.Now().UTC()})
}

func alertNeedsReview(orderNo, reason string) string {
	return fmt.Sprintf("⚠️ 订单待核实\n订单：%s\n原因：%s\n请到后台工作台核对网关侧状态后处理。", orderNo, reason)
}

func alertLatePayment(orderNo string, amount domain.Cents, providerRef string) string {
	return fmt.Sprintf("⚠️ 收到迟到款\n订单：%s\n金额：$%s\n交易号：%s\n订单已关闭或已由其它支付完成，请到后台核销或退款。", orderNo, amount, providerRef)
}

func alertPaidUndelivered(orderNo string, pendingItems int) string {
	return fmt.Sprintf("📦 新的待交付订单\n订单：%s\n待人工交付：%d 项", orderNo, pendingItems)
}

func alertStockLow(productName, skuName string, remaining int64) string {
	return fmt.Sprintf("📉 库存偏低\n%s · %s\n剩余：%d", productName, skuName, remaining)
}

// DeliverTelegramAlert 发送一条已入队的告警，供 worker 调用。
// 返回 nil 表示已发送或无需发送；返回的错误可用 notify.AsFailure 分类决定重试策略。
func (s *Service) DeliverTelegramAlert(ctx context.Context, args jobs.TelegramAlert) error {
	if !args.CreatedAt.IsZero() && s.Now().Sub(args.CreatedAt) > alertMaxAge {
		return nil
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return err
	}
	if !st.telegram.Enabled || st.telegram.ChatID == "" || st.telegram.BotTokenEnc == "" {
		return nil
	}
	token, err := s.decryptSetting(st.telegram.BotTokenEnc)
	if err != nil {
		return fmt.Errorf("解密 Telegram Bot Token: %w", err)
	}
	return s.Telegram.Send(ctx, token, st.telegram.ChatID, args.Text)
}
