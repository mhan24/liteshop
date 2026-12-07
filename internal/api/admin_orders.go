package api

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"liteshop/internal/domain"
	"liteshop/internal/service"
)

type adminOrderSummaryDTO struct {
	OrderNo        string     `json:"orderNo"`
	Email          string     `json:"email"`
	Status         string     `json:"status" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
	TotalCents     int64      `json:"totalCents"`
	Summary        string     `json:"summary,omitempty"`
	ReviewReason   string     `json:"reviewReason,omitempty"`
	HasLatePayment bool       `json:"hasLatePayment" doc:"有未核销的迟到款"`
	ShortStock     bool       `json:"shortStock" doc:"已支付但卡密不足，尚未发完"`
	CreatedAt      time.Time  `json:"createdAt"`
	PaidAt         *time.Time `json:"paidAt,omitempty"`
}

func toAdminOrderSummary(r service.AdminOrderSummary) adminOrderSummaryDTO {
	return adminOrderSummaryDTO{
		OrderNo: r.OrderNo, Email: r.Email, Status: string(r.Status), TotalCents: int64(r.Total), Summary: r.Summary,
		ReviewReason: r.ReviewReason, HasLatePayment: r.HasLatePayment, ShortStock: r.ShortStock,
		CreatedAt: r.CreatedAt, PaidAt: r.PaidAt,
	}
}

type paymentDTO struct {
	ID          int64      `json:"id"`
	Channel     string     `json:"channel" enum:"litepay,mock"`
	ProviderRef string     `json:"providerRef,omitempty" doc:"网关交易号"`
	Status      string     `json:"status" enum:"pending,confirmed,expired,failed,late"`
	IsCurrent   bool       `json:"isCurrent"`
	AmountCents int64      `json:"amountCents"`
	ExpiresAt   *time.Time `json:"expiresAt,omitempty"`
	ConfirmedAt *time.Time `json:"confirmedAt,omitempty"`
	ReviewedBy  string     `json:"reviewedBy,omitempty"`
	ReviewNote  string     `json:"reviewNote,omitempty"`
	ReviewedAt  *time.Time `json:"reviewedAt,omitempty"`
	CreatedAt   time.Time  `json:"createdAt"`
}

type adminOrderDTO struct {
	OrderDTO
	Version      int32        `json:"version"`
	ReviewReason string       `json:"reviewReason,omitempty"`
	BuyerID      *int32       `json:"buyerId,omitempty"`
	Payments     []paymentDTO `json:"payments"`
}

type lowStockDTO struct {
	SkuID       int32  `json:"skuId"`
	SkuCode     string `json:"skuCode"`
	SkuName     string `json:"skuName"`
	ProductName string `json:"productName"`
	Fulfillment string `json:"fulfillment" enum:"auto,manual"`
	Stock       int    `json:"stock"`
}

type dashboardDTO struct {
	PaidOrders      int                    `json:"paidOrders" doc:"最近 24 小时成交单数"`
	PaidAmountCents int64                  `json:"paidAmountCents" doc:"最近 24 小时成交金额"`
	ManualPending   int                    `json:"manualPending" doc:"待人工交付的订单行"`
	OpenCases       int                    `json:"openCases" doc:"未结售后工单"`
	NeedsReview     int                    `json:"needsReview" doc:"待核实订单"`
	LatePayments    int                    `json:"latePayments" doc:"未核销的迟到款"`
	ShortStock      int                    `json:"shortStock" doc:"已支付但缺货的订单"`
	RecentOrders    []adminOrderSummaryDTO `json:"recentOrders"`
	LowStock        []lowStockDTO          `json:"lowStock"`
}

type manualQueueItemDTO struct {
	ItemID         int64             `json:"itemId"`
	OrderNo        string            `json:"orderNo"`
	Email          string            `json:"email"`
	ProductName    string            `json:"productName"`
	SkuName        string            `json:"skuName"`
	Quantity       int               `json:"quantity"`
	LineTotalCents int64             `json:"lineTotalCents"`
	InputValues    map[string]string `json:"inputValues"`
	PaidAt         *time.Time        `json:"paidAt,omitempty"`
}

func (h *handlers) registerAdminOrders(api huma.API) {
	register(api, operation(http.MethodGet, "/api/admin/dashboard", "getDashboard", "概览", tagAdmin),
		func(ctx context.Context, _ *empty) (*struct{ Body dashboardDTO }, error) {
			d, err := h.svc.Dashboard(ctx)
			if err != nil {
				return nil, err
			}
			out := dashboardDTO{
				PaidOrders: d.PaidOrders, PaidAmountCents: int64(d.PaidAmount), ManualPending: d.ManualPending,
				OpenCases: d.OpenCases, NeedsReview: d.NeedsReview, LatePayments: d.LatePayments, ShortStock: d.ShortStock,
				RecentOrders: make([]adminOrderSummaryDTO, 0, len(d.RecentOrders)), LowStock: make([]lowStockDTO, 0, len(d.LowStock)),
			}
			for _, r := range d.RecentOrders {
				out.RecentOrders = append(out.RecentOrders, toAdminOrderSummary(r))
			}
			for _, r := range d.LowStock {
				out.LowStock = append(out.LowStock, lowStockDTO{
					SkuID: r.SkuID, SkuCode: r.SkuCode, SkuName: r.SkuName, ProductName: r.ProductName,
					Fulfillment: string(r.Fulfillment), Stock: r.Stock,
				})
			}
			return &struct{ Body dashboardDTO }{out}, nil
		})

	type ordersOutput struct {
		Body struct {
			Items []adminOrderSummaryDTO `json:"items"`
			Total int                    `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/orders", "listOrders", "订单列表", tagOrders),
		func(ctx context.Context, in *struct {
			PageQuery
			Status     string `query:"status" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
			Keyword    string `query:"q" maxLength:"100" doc:"订单号 / 邮箱 / 网关交易号"`
			Review     bool   `query:"review" doc:"只看需要人工核实的订单"`
			ShortStock bool   `query:"shortStock" doc:"只看已支付但缺货的订单"`
		}) (*ordersOutput, error) {
			rows, total, err := h.svc.ListAdminOrders(ctx, service.OrderFilter{
				Status: in.Status, Keyword: in.Keyword, OnlyReview: in.Review, OnlyShortStock: in.ShortStock,
			}, in.page())
			if err != nil {
				return nil, err
			}
			out := &ordersOutput{}
			out.Body.Total = total
			out.Body.Items = make([]adminOrderSummaryDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, toAdminOrderSummary(r))
			}
			return out, nil
		})

	type orderPath struct {
		OrderNo string `path:"orderNo"`
	}
	register(api, operation(http.MethodGet, "/api/admin/orders/{orderNo}", "getOrder", "订单详情", tagOrders),
		func(ctx context.Context, in *orderPath) (*struct{ Body adminOrderDTO }, error) {
			v, err := h.svc.AdminOrder(ctx, in.OrderNo)
			if err != nil {
				return nil, err
			}
			out := adminOrderDTO{
				OrderDTO: toOrderDTO(v.OrderView), Version: v.Version, ReviewReason: v.ReviewReason, BuyerID: v.BuyerID,
				Payments: make([]paymentDTO, 0, len(v.Payments)),
			}
			for _, p := range v.Payments {
				out.Payments = append(out.Payments, paymentDTO{
					ID: p.ID, Channel: p.Channel, ProviderRef: p.ProviderRef, Status: p.Status, IsCurrent: p.IsCurrent,
					AmountCents: int64(p.Amount), ExpiresAt: p.ExpiresAt, ConfirmedAt: p.ConfirmedAt,
					ReviewedBy: p.ReviewedBy, ReviewNote: p.ReviewNote, ReviewedAt: p.ReviewedAt, CreatedAt: p.CreatedAt,
				})
			}
			return &struct{ Body adminOrderDTO }{out}, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/orders/{orderNo}/cancel", "adminCancelOrder", "取消待支付订单", tagOrders),
		func(ctx context.Context, in *orderPath) (*okOutput, error) {
			return ok(), h.svc.AdminCancelOrder(ctx, actor(ctx), in.OrderNo)
		})

	register(api, operation(http.MethodPost, "/api/admin/orders/{orderNo}/review", "resolveReview", "处理待核实订单", tagOrders),
		func(ctx context.Context, in *struct {
			OrderNo string `path:"orderNo"`
			Body    struct {
				Version  int32  `json:"version"`
				Decision string `json:"decision" enum:"paid,close" doc:"paid：已核实收款并发货；close：已核实未收款，关单释放库存"`
				Note     string `json:"note" doc:"核实说明"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.ResolveReview(ctx, actor(ctx), in.OrderNo, in.Body.Version, service.ReviewDecision(in.Body.Decision), in.Body.Note)
		})

	register(api, operation(http.MethodPost, "/api/admin/orders/{orderNo}/items/{itemId}/fulfill", "fulfillItem", "人工交付订单行", tagOrders),
		func(ctx context.Context, in *struct {
			OrderNo string `path:"orderNo"`
			ItemID  int64  `path:"itemId"`
			Body    struct {
				Content string `json:"content" doc:"交付内容，会发到买家邮箱"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.FulfillItem(ctx, actor(ctx), in.OrderNo, in.ItemID, in.Body.Content)
		})

	register(api, operation(http.MethodPost, "/api/admin/orders/{orderNo}/retry-delivery", "retryDelivery", "补货后重试自动交付", tagOrders),
		func(ctx context.Context, in *orderPath) (*okOutput, error) {
			return ok(), h.svc.RetryDelivery(ctx, actor(ctx), in.OrderNo)
		})

	register(api, operation(http.MethodPost, "/api/admin/orders/{orderNo}/resend-email", "resendDeliveryEmails", "重发交付邮件", tagOrders),
		func(ctx context.Context, in *orderPath) (*struct {
			Body struct {
				Queued int `json:"queued" doc:"已排队的邮件数"`
			}
		}, error) {
			n, err := h.svc.ResendDeliveryEmails(ctx, actor(ctx), in.OrderNo)
			if err != nil {
				return nil, err
			}
			out := &struct {
				Body struct {
					Queued int `json:"queued" doc:"已排队的邮件数"`
				}
			}{}
			out.Body.Queued = n
			return out, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/payments/{id}/review", "reviewLatePayment", "核销迟到款", tagOrders),
		func(ctx context.Context, in *struct {
			ID   int64 `path:"id"`
			Body struct {
				Note string `json:"note" doc:"处理说明，如「已原路退回」"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.ReviewLatePayment(ctx, actor(ctx), in.ID, in.Body.Note)
		})

	register(api, operation(http.MethodPost, "/api/admin/orders/{orderNo}/refunds", "recordRefund", "登记退款（店主）", tagOrders),
		func(ctx context.Context, in *struct {
			OrderNo string `path:"orderNo"`
			Body    struct {
				ItemID      *int64 `json:"itemId,omitempty" doc:"针对某个订单行的退款"`
				PaymentID   *int64 `json:"paymentId,omitempty" doc:"退回某笔迟到款"`
				CaseID      *int64 `json:"caseId,omitempty" doc:"关联的售后工单"`
				AmountCents int64  `json:"amountCents"`
				ExternalRef string `json:"externalRef" doc:"站外退款凭证号，全局唯一"`
				Reason      string `json:"reason"`
			}
		}) (*struct{ Body refundDTO }, error) {
			r, err := h.svc.RecordRefund(ctx, actor(ctx), service.RefundInput{
				OrderNo: in.OrderNo, ItemID: in.Body.ItemID, PaymentID: in.Body.PaymentID, CaseID: in.Body.CaseID,
				Amount: domain.Cents(in.Body.AmountCents), ExternalRef: in.Body.ExternalRef, Reason: in.Body.Reason,
			})
			if err != nil {
				return nil, err
			}
			return &struct{ Body refundDTO }{toRefundDTO(r)}, nil
		})

	type queueOutput struct {
		Body struct {
			Items []manualQueueItemDTO `json:"items"`
			Total int                  `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/manual-queue", "listManualQueue", "待人工交付队列", tagOrders),
		func(ctx context.Context, in *PageQuery) (*queueOutput, error) {
			rows, total, err := h.svc.ManualQueue(ctx, in.page())
			if err != nil {
				return nil, err
			}
			out := &queueOutput{}
			out.Body.Total = total
			out.Body.Items = make([]manualQueueItemDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, manualQueueItemDTO{
					ItemID: r.ItemID, OrderNo: r.OrderNo, Email: r.Email, ProductName: r.ProductName, SkuName: r.SkuName,
					Quantity: r.Quantity, LineTotalCents: int64(r.LineTotal), InputValues: r.InputValues, PaidAt: r.PaidAt,
				})
			}
			return out, nil
		})
}

// ---- 售后 ----

type workbenchCaseDTO struct {
	CaseDTO
	OrderNo        string      `json:"orderNo"`
	Email          string      `json:"email"`
	OrderStatus    string      `json:"orderStatus" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
	ProductName    string      `json:"productName"`
	SkuName        string      `json:"skuName"`
	Quantity       int         `json:"quantity"`
	LineTotalCents int64       `json:"lineTotalCents"`
	Delivered      bool        `json:"delivered" doc:"订单行是否已交付（补发的前提）"`
	Refunds        []refundDTO `json:"refunds"`
}

func toWorkbenchCase(c service.WorkbenchCase) workbenchCaseDTO {
	out := workbenchCaseDTO{
		CaseDTO: toCaseDTO(c.CaseView), OrderNo: c.OrderNo, Email: c.Email, OrderStatus: string(c.OrderStatus),
		ProductName: c.ProductName, SkuName: c.SkuName, Quantity: c.Quantity, LineTotalCents: int64(c.LineTotal),
		Delivered: c.Delivered, Refunds: make([]refundDTO, 0, len(c.Refunds)),
	}
	for _, r := range c.Refunds {
		out.Refunds = append(out.Refunds, toRefundDTO(r))
	}
	return out
}

func (h *handlers) registerAdminSupport(api huma.API) {
	type casesOutput struct {
		Body struct {
			Items []workbenchCaseDTO `json:"items"`
			Total int                `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/admin/cases", "listCases", "售后工单列表", tagSupport),
		func(ctx context.Context, in *struct {
			PageQuery
			Status string `query:"status" enum:"open,closed" default:"open"`
		}) (*casesOutput, error) {
			rows, total, err := h.svc.ListCases(ctx, in.Status, in.page())
			if err != nil {
				return nil, err
			}
			out := &casesOutput{}
			out.Body.Total = total
			out.Body.Items = make([]workbenchCaseDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, toWorkbenchCase(r))
			}
			return out, nil
		})

	register(api, operation(http.MethodGet, "/api/admin/cases/{id}", "getCase", "售后工单详情", tagSupport),
		func(ctx context.Context, in *struct {
			ID int64 `path:"id"`
		}) (*struct{ Body workbenchCaseDTO }, error) {
			c, err := h.svc.GetCase(ctx, in.ID)
			if err != nil {
				return nil, err
			}
			return &struct{ Body workbenchCaseDTO }{toWorkbenchCase(c)}, nil
		})

	register(api, operation(http.MethodPost, "/api/admin/cases/{id}/reply", "replyCase", "回复买家", tagSupport),
		func(ctx context.Context, in *struct {
			ID   int64 `path:"id"`
			Body struct {
				Version int32  `json:"version"`
				Message string `json:"message"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.ReplyCase(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.Message)
		})

	register(api, operation(http.MethodPost, "/api/admin/cases/{id}/supplement", "supplementCase", "补发并结案", tagSupport),
		func(ctx context.Context, in *struct {
			ID   int64 `path:"id"`
			Body struct {
				Version int32  `json:"version"`
				Message string `json:"message"`
				Content string `json:"content" doc:"补发内容（如替换的卡密），加密保存"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.SupplementCase(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.Message, in.Body.Content)
		})

	register(api, operation(http.MethodPost, "/api/admin/cases/{id}/close", "closeCase", "结案", tagSupport),
		func(ctx context.Context, in *struct {
			ID   int64 `path:"id"`
			Body struct {
				Version    int32  `json:"version"`
				Resolution string `json:"resolution" doc:"处理结论"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.CloseCase(ctx, actor(ctx), in.ID, in.Body.Version, in.Body.Resolution)
		})
}
