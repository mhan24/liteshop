package api

import (
	"time"

	"liteshop/internal/service"
)

// 以下是买家与后台共用的响应结构。金额字段以 Cents 结尾，单位是分。

type caseEventDTO struct {
	Action    string    `json:"action" enum:"reply,supplement,close"`
	ActorName string    `json:"actorName,omitempty" doc:"处理人（仅后台可见）"`
	Message   string    `json:"message"`
	Content   string    `json:"content,omitempty" doc:"补发内容（仅 supplement）"`
	CreatedAt time.Time `json:"createdAt"`
}

type CaseDTO struct {
	ID         int64          `json:"id"`
	ItemID     int64          `json:"itemId"`
	Reason     string         `json:"reason"`
	Status     string         `json:"status" enum:"open,closed"`
	Resolution string         `json:"resolution,omitempty"`
	Version    int32          `json:"version"`
	CreatedAt  time.Time      `json:"createdAt"`
	ClosedAt   *time.Time     `json:"closedAt,omitempty"`
	Events     []caseEventDTO `json:"events"`
}

type orderItemDTO struct {
	ID             int64             `json:"id"`
	ProductName    string            `json:"productName"`
	SkuName        string            `json:"skuName"`
	SkuCode        string            `json:"skuCode"`
	Fulfillment    string            `json:"fulfillment" enum:"auto,manual"`
	InputValues    map[string]string `json:"inputValues"`
	UnitPriceCents int64             `json:"unitPriceCents"`
	Quantity       int               `json:"quantity"`
	LineTotalCents int64             `json:"lineTotalCents"`
	Delivered      bool              `json:"delivered"`
	DeliveredAt    *time.Time        `json:"deliveredAt,omitempty"`
	Content        string            `json:"content,omitempty" doc:"交付内容"`
}

type refundDTO struct {
	ID          int64     `json:"id"`
	ItemID      *int64    `json:"itemId,omitempty"`
	PaymentID   *int64    `json:"paymentId,omitempty"`
	CaseID      *int64    `json:"caseId,omitempty"`
	AmountCents int64     `json:"amountCents"`
	ExternalRef string    `json:"externalRef,omitempty" doc:"退款凭证号（仅后台可见）"`
	Reason      string    `json:"reason"`
	RecordedBy  string    `json:"recordedBy,omitempty" doc:"登记人（仅后台可见）"`
	CreatedAt   time.Time `json:"createdAt"`
}

const orderStatusEnum = "awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"

type OrderDTO struct {
	OrderNo     string         `json:"orderNo"`
	Email       string         `json:"email"`
	Status      string         `json:"status" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
	TotalCents  int64          `json:"totalCents"`
	CreatedAt   time.Time      `json:"createdAt"`
	ExpiresAt   *time.Time     `json:"expiresAt,omitempty"`
	PaidAt      *time.Time     `json:"paidAt,omitempty"`
	CompletedAt *time.Time     `json:"completedAt,omitempty"`
	ClosedAt    *time.Time     `json:"closedAt,omitempty"`
	CloseReason string         `json:"closeReason,omitempty"`
	PaymentURL  string         `json:"paymentUrl,omitempty" doc:"收银台地址，仅待支付时有值"`
	Claimed     bool           `json:"claimed" doc:"是否已归属某个会员账号"`
	Items       []orderItemDTO `json:"items"`
	Cases       []CaseDTO      `json:"cases"`
	Refunds     []refundDTO    `json:"refunds"`
}

func toCaseDTO(c service.CaseView) CaseDTO {
	out := CaseDTO{
		ID: c.ID, ItemID: c.ItemID, Reason: c.Reason, Status: c.Status, Resolution: c.Resolution, Version: c.Version,
		CreatedAt: c.CreatedAt, ClosedAt: c.ClosedAt, Events: make([]caseEventDTO, 0, len(c.Events)),
	}
	for _, e := range c.Events {
		out.Events = append(out.Events, caseEventDTO{
			Action: e.Action, ActorName: e.ActorName, Message: e.Message, Content: e.Content, CreatedAt: e.CreatedAt,
		})
	}
	return out
}

func toRefundDTO(r service.RefundView) refundDTO {
	return refundDTO{
		ID: r.ID, ItemID: r.ItemID, PaymentID: r.PaymentID, CaseID: r.CaseID, AmountCents: int64(r.Amount),
		ExternalRef: r.ExternalRef, Reason: r.Reason, RecordedBy: r.RecordedBy, CreatedAt: r.CreatedAt,
	}
}

func toOrderDTO(v service.OrderView) OrderDTO {
	out := OrderDTO{
		OrderNo: v.OrderNo, Email: v.Email, Status: string(v.Status), TotalCents: int64(v.Total), CreatedAt: v.CreatedAt,
		ExpiresAt: v.ExpiresAt, PaidAt: v.PaidAt, CompletedAt: v.CompletedAt, ClosedAt: v.ClosedAt,
		CloseReason: v.CloseReason, PaymentURL: v.PaymentURL, Claimed: v.Claimed,
		Items:   make([]orderItemDTO, 0, len(v.Items)),
		Cases:   make([]CaseDTO, 0, len(v.Cases)),
		Refunds: make([]refundDTO, 0, len(v.Refunds)),
	}
	for _, it := range v.Items {
		out.Items = append(out.Items, orderItemDTO{
			ID: it.ID, ProductName: it.ProductName, SkuName: it.SkuName, SkuCode: it.SkuCode,
			Fulfillment: string(it.Fulfillment), InputValues: it.InputValues, UnitPriceCents: int64(it.UnitPrice),
			Quantity: it.Quantity, LineTotalCents: int64(it.LineTotal), Delivered: it.Delivered,
			DeliveredAt: it.DeliveredAt, Content: it.Content,
		})
	}
	for _, c := range v.Cases {
		out.Cases = append(out.Cases, toCaseDTO(c))
	}
	for _, r := range v.Refunds {
		out.Refunds = append(out.Refunds, toRefundDTO(r))
	}
	return out
}

// secretDTO 描述对一个密钥字段的修改：给出 value 表示替换，clear 表示清除，都不给表示保持不变。
type secretDTO struct {
	Value *string `json:"value,omitempty" doc:"新值；不传表示保持不变"`
	Clear bool    `json:"clear,omitempty" doc:"为 true 时清除已保存的值"`
}

func (s secretDTO) input() service.SecretInput {
	return service.SecretInput{Value: s.Value, Clear: s.Clear}
}

var _ = orderStatusEnum
