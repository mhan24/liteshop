// Package jobs 定义 River 任务的参数。
//
// 参数类型单独成包：service 在业务事务里入队，worker 负责执行，
// 两边都依赖这里而互不依赖。
package jobs

import (
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivertype"
)

// 队列名。每个队列独立配置并发度，邮件拥堵不会拖慢支付撤单。
const (
	QueueEmail   = "email"
	QueuePayment = "payment"
	QueueNotify  = "notify"
	QueueSystem  = "system"
)

// activeStates 是「任务尚未结束」的状态集合：同一去重键下只要还有一个未结束的任务，
// 就不重复入队；结束后允许再次入队。
var activeStates = []rivertype.JobState{
	rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRetryable,
	rivertype.JobStateRunning, rivertype.JobStateScheduled,
}

// DeliveryEmail 把一条交付记录的内容发给买家。按交付记录去重。
type DeliveryEmail struct {
	DeliveryID int64 `json:"delivery_id" river:"unique"`
}

func (DeliveryEmail) Kind() string { return "delivery_email" }

func (DeliveryEmail) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueEmail,
		MaxAttempts: 8,
		UniqueOpts:  river.UniqueOpts{ByArgs: true, ByState: activeStates},
	}
}

// AlertKind 是运营告警的类型。
type AlertKind string

const (
	AlertOrderNeedsReview AlertKind = "order_needs_review"
	AlertPaymentLate      AlertKind = "payment_late"
	AlertPaidUndelivered  AlertKind = "paid_undelivered"
	AlertStockLow         AlertKind = "stock_low"
	AlertSupportCase      AlertKind = "support_case"
	AlertTest             AlertKind = "test"
)

// TelegramAlert 向运营的 Telegram 发送一条告警。文本在入队时已生成，
// 之后订单状态再变也不影响这条「当时发生了什么」的记录。
type TelegramAlert struct {
	AlertKind AlertKind `json:"alert_kind"`
	Text      string    `json:"text"`
	// CreatedAt 用于放弃积压过久的告警，避免配置好 Telegram 后一次性刷屏陈旧消息。
	CreatedAt time.Time `json:"created_at"`
}

func (TelegramAlert) Kind() string { return "telegram_alert" }

func (TelegramAlert) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: QueueNotify, MaxAttempts: 6}
}

// CancelGatewayPayment 请求网关关闭 cancelling 订单的交易；网关确认后才释放库存。
// 按订单去重：重复的关单请求只对应一个在途任务。
type CancelGatewayPayment struct {
	OrderNo string `json:"order_no" river:"unique"`
}

func (CancelGatewayPayment) Kind() string { return "cancel_gateway_payment" }

func (CancelGatewayPayment) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueuePayment,
		MaxAttempts: 6,
		UniqueOpts:  river.UniqueOpts{ByArgs: true, ByState: activeStates},
	}
}

// SweepExpiredOrders 周期性地把超时未付的订单转入关单流程。
type SweepExpiredOrders struct{}

func (SweepExpiredOrders) Kind() string { return "sweep_expired_orders" }

func (SweepExpiredOrders) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: QueueSystem, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByState: activeStates}}
}

// PurgeExpiredRecords 周期性地清理过期会话、验证码、回执与陈旧日志。
type PurgeExpiredRecords struct{}

func (PurgeExpiredRecords) Kind() string { return "purge_expired_records" }

func (PurgeExpiredRecords) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: QueueSystem, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByState: activeStates}}
}

// NewInserter 创建只负责入队的 River 客户端（不消费任务），供业务事务内入队使用。
func NewInserter(pool *pgxpool.Pool) (*river.Client[pgx.Tx], error) {
	return river.NewClient(riverpgxv5.New(pool), &river.Config{})
}
