package api

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"liteshop/internal/domain"
	"liteshop/internal/service"
)

// ---- 站点与目录 ----

type siteDTO struct {
	SiteName         string `json:"siteName"`
	SupportURL       string `json:"supportUrl,omitempty"`
	Announcement     string `json:"announcement,omitempty"`
	TurnstileSiteKey string `json:"turnstileSiteKey,omitempty" doc:"非空表示下单与验证码接口需要人机验证令牌"`
	PaymentReady     bool   `json:"paymentReady" doc:"收款通道是否可用"`
	EmailReady       bool   `json:"emailReady" doc:"邮件是否可用（注册、找回密码依赖它）"`
	MockPayment      bool   `json:"mockPayment" doc:"是否处于模拟收款模式（仅开发环境）"`
}

type storeCategoryDTO struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type storeSkuDTO struct {
	ID          int32    `json:"id"`
	Code        string   `json:"code"`
	Name        string   `json:"name"`
	PriceCents  int64    `json:"priceCents"`
	Fulfillment string   `json:"fulfillment" enum:"auto,manual"`
	InputFields []string `json:"inputFields" doc:"下单时需要买家填写的资料字段"`
	Stock       int      `json:"stock"`
}

type storeProductDTO struct {
	ID           int32         `json:"id"`
	Slug         string        `json:"slug"`
	Name         string        `json:"name"`
	Description  string        `json:"description"`
	ImageURL     string        `json:"imageUrl,omitempty"`
	CategorySlug string        `json:"categorySlug,omitempty"`
	CategoryName string        `json:"categoryName,omitempty"`
	Skus         []storeSkuDTO `json:"skus"`
}

func toStoreProduct(p service.StoreProduct) storeProductDTO {
	out := storeProductDTO{
		ID: p.ID, Slug: p.Slug, Name: p.Name, Description: p.Description, ImageURL: p.ImageURL,
		CategorySlug: p.CategorySlug, CategoryName: p.CategoryName, Skus: make([]storeSkuDTO, 0, len(p.Skus)),
	}
	for _, s := range p.Skus {
		out.Skus = append(out.Skus, storeSkuDTO{
			ID: s.ID, Code: s.Code, Name: s.Name, PriceCents: int64(s.Price), Fulfillment: string(s.Fulfillment),
			InputFields: s.InputFields, Stock: s.Stock,
		})
	}
	return out
}

type quoteSkuDTO struct {
	ID          int32    `json:"id"`
	SkuName     string   `json:"skuName"`
	ProductName string   `json:"productName"`
	ProductSlug string   `json:"productSlug"`
	PriceCents  int64    `json:"priceCents"`
	Fulfillment string   `json:"fulfillment" enum:"auto,manual"`
	InputFields []string `json:"inputFields"`
	Stock       int      `json:"stock"`
}

// ---- 结账与订单 ----

type checkoutItemDTO struct {
	SkuID          int32             `json:"skuId"`
	Quantity       int               `json:"quantity"`
	UnitPriceCents int64             `json:"unitPriceCents" doc:"买家看到的单价；与当前价格不一致时返回 PRICE_CHANGED"`
	InputValues    map[string]string `json:"inputValues,omitempty"`
}

type checkoutResultDTO struct {
	OrderNo       string     `json:"orderNo"`
	QueryPassword string     `json:"queryPassword" doc:"游客查单密码，只在下单后 24 小时内回显"`
	Status        string     `json:"status" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
	PaymentURL    string     `json:"paymentUrl,omitempty"`
	ExpiresAt     *time.Time `json:"expiresAt,omitempty"`
	TotalCents    int64      `json:"totalCents"`
	Replayed      bool       `json:"replayed" doc:"true 表示这是同一幂等键的重放"`
}

type orderStatusDTO struct {
	OrderNo    string     `json:"orderNo"`
	Status     string     `json:"status" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
	TotalCents int64      `json:"totalCents"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	PaymentURL string     `json:"paymentUrl,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
}

// GuestCredentials 是游客访问订单的凭据；已登录且订单归属本人时可以不传。
type GuestCredentials struct {
	Email    string `json:"email,omitempty"`
	Password string `json:"password,omitempty" doc:"查单密码"`
}

func (h *handlers) access(ctx context.Context, orderNo string, creds GuestCredentials) service.OrderAccess {
	a := service.OrderAccess{OrderNo: orderNo, Email: creds.Email, Password: creds.Password, ClientIP: clientIP(ctx)}
	if b, ok := buyer(ctx); ok {
		a.BuyerID = b.ID
	}
	return a
}

type buyerOrderDTO struct {
	OrderNo    string    `json:"orderNo"`
	Status     string    `json:"status" enum:"awaiting_payment_init,awaiting_payment,cancelling,needs_review,paid,completed,closed"`
	TotalCents int64     `json:"totalCents"`
	Summary    string    `json:"summary"`
	CreatedAt  time.Time `json:"createdAt"`
}

type buyerSessionDTO struct {
	Authenticated bool   `json:"authenticated"`
	Email         string `json:"email,omitempty"`
	CSRFToken     string `json:"csrfToken,omitempty" doc:"已登录时，写操作需在 X-CSRF-Token 头里带上它"`
}

type buyerSessionOutput struct {
	SetCookie []http.Cookie `header:"Set-Cookie"`
	Body      buyerSessionDTO
}

func (h *handlers) buyerSession(token string, b service.Buyer) *buyerSessionOutput {
	return &buyerSessionOutput{
		SetCookie: []http.Cookie{h.cookies.buyer(token)},
		Body:      buyerSessionDTO{Authenticated: true, Email: b.Email, CSRFToken: h.svc.BuyerCSRFToken(token)},
	}
}

func (h *handlers) registerShop(api huma.API) {
	// 公开只读接口共用一个宽松的按 IP 限流。
	read := func(ctx context.Context) error { return h.svc.AllowPublicRead(ctx, clientIP(ctx)) }

	register(api, operation(http.MethodGet, "/api/shop/site", "getSite", "站点信息", tagShop),
		func(ctx context.Context, _ *empty) (*struct{ Body siteDTO }, error) {
			site, err := h.svc.PublicSite(ctx)
			if err != nil {
				return nil, err
			}
			return &struct{ Body siteDTO }{siteDTO{
				SiteName: site.SiteName, SupportURL: site.SupportURL, Announcement: site.Announcement,
				TurnstileSiteKey: site.TurnstileSiteKey, PaymentReady: site.PaymentReady, EmailReady: site.EmailReady,
				MockPayment: h.svc.PaymentDriver() == "mock",
			}}, nil
		})

	register(api, operation(http.MethodGet, "/api/shop/categories", "listStoreCategories", "分类导航", tagShop),
		func(ctx context.Context, _ *empty) (*struct {
			Body struct {
				Items []storeCategoryDTO `json:"items"`
			}
		}, error) {
			if err := read(ctx); err != nil {
				return nil, err
			}
			rows, err := h.svc.StoreCategories(ctx)
			if err != nil {
				return nil, err
			}
			out := &struct {
				Body struct {
					Items []storeCategoryDTO `json:"items"`
				}
			}{}
			out.Body.Items = make([]storeCategoryDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, storeCategoryDTO{Slug: r.Slug, Name: r.Name, Description: r.Description})
			}
			return out, nil
		})

	type storeProductsOutput struct {
		Body struct {
			Items []storeProductDTO `json:"items"`
		}
	}
	register(api, operation(http.MethodGet, "/api/shop/products", "listStoreProducts", "在售商品", tagShop),
		func(ctx context.Context, in *struct {
			Category string `query:"category" doc:"分类标识"`
			Keyword  string `query:"q" maxLength:"100" doc:"搜索关键词"`
		}) (*storeProductsOutput, error) {
			if err := read(ctx); err != nil {
				return nil, err
			}
			rows, err := h.svc.StoreCatalog(ctx, service.StoreQuery{CategorySlug: in.Category, Keyword: in.Keyword})
			if err != nil {
				return nil, err
			}
			out := &storeProductsOutput{}
			out.Body.Items = make([]storeProductDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, toStoreProduct(r))
			}
			return out, nil
		})

	register(api, operation(http.MethodGet, "/api/shop/products/{slug}", "getStoreProduct", "商品详情", tagShop),
		func(ctx context.Context, in *struct {
			Slug string `path:"slug"`
		}) (*struct{ Body storeProductDTO }, error) {
			if err := read(ctx); err != nil {
				return nil, err
			}
			p, err := h.svc.StoreProductBySlug(ctx, in.Slug)
			if err != nil {
				return nil, err
			}
			return &struct{ Body storeProductDTO }{toStoreProduct(p)}, nil
		})

	type quoteOutput struct {
		Body struct {
			Items []quoteSkuDTO `json:"items" doc:"仍可购买的规格；已下架的不在其中"`
		}
	}
	register(api, operation(http.MethodPost, "/api/shop/quote", "quoteCart", "购物车报价", tagShop),
		func(ctx context.Context, in *struct {
			Body struct {
				SkuIDs []int32 `json:"skuIds" maxItems:"50"`
			}
		}) (*quoteOutput, error) {
			if err := read(ctx); err != nil {
				return nil, err
			}
			rows, err := h.svc.Quote(ctx, in.Body.SkuIDs)
			if err != nil {
				return nil, err
			}
			out := &quoteOutput{}
			out.Body.Items = make([]quoteSkuDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, quoteSkuDTO{
					ID: r.ID, SkuName: r.SkuName, ProductName: r.ProductName, ProductSlug: r.ProductSlug,
					PriceCents: int64(r.Price), Fulfillment: string(r.Fulfillment), InputFields: r.InputFields, Stock: r.Stock,
				})
			}
			return out, nil
		})

	register(api, operation(http.MethodPost, "/api/shop/checkout", "checkout", "下单", tagShop),
		func(ctx context.Context, in *struct {
			IdempotencyKey string `header:"Idempotency-Key" required:"true" doc:"每次结账意图生成一个随机键；重试时复用它"`
			Body           struct {
				Email      string            `json:"email"`
				Items      []checkoutItemDTO `json:"items"`
				HumanToken string            `json:"humanToken,omitempty" doc:"Turnstile 令牌"`
			}
		}) (*struct{ Body checkoutResultDTO }, error) {
			input := service.CheckoutInput{
				IdempotencyKey: in.IdempotencyKey, Email: in.Body.Email, HumanToken: in.Body.HumanToken, ClientIP: clientIP(ctx),
				Items: make([]service.CheckoutItem, 0, len(in.Body.Items)),
			}
			if b, ok := buyer(ctx); ok {
				input.BuyerID = b.ID
			}
			for _, it := range in.Body.Items {
				input.Items = append(input.Items, service.CheckoutItem{
					SkuID: it.SkuID, Quantity: it.Quantity, UnitPrice: domain.Cents(it.UnitPriceCents), InputValues: it.InputValues,
				})
			}
			result, err := h.svc.Checkout(ctx, input)
			if err != nil {
				return nil, err
			}
			return &struct{ Body checkoutResultDTO }{checkoutResultDTO{
				OrderNo: result.OrderNo, QueryPassword: result.QueryPassword, Status: string(result.Status),
				PaymentURL: result.PaymentURL, ExpiresAt: result.ExpiresAt, TotalCents: int64(result.Total), Replayed: result.Replayed,
			}}, nil
		})

	register(api, operation(http.MethodGet, "/api/shop/orders/{orderNo}/status", "getOrderStatus", "订单状态（支付页轮询）", tagShop),
		func(ctx context.Context, in *struct {
			OrderNo string `path:"orderNo"`
		}) (*struct{ Body orderStatusDTO }, error) {
			if err := read(ctx); err != nil {
				return nil, err
			}
			st, err := h.svc.OrderStatus(ctx, in.OrderNo)
			if err != nil {
				return nil, err
			}
			return &struct{ Body orderStatusDTO }{orderStatusDTO{
				OrderNo: st.OrderNo, Status: string(st.Status), TotalCents: int64(st.Total), ExpiresAt: st.ExpiresAt,
				PaymentURL: st.PaymentURL, CreatedAt: st.CreatedAt,
			}}, nil
		})

	type orderInput struct {
		OrderNo string `path:"orderNo"`
		Body    GuestCredentials
	}
	// 查单用 POST：查单密码放在请求体里，不进入 URL 与访问日志。
	register(api, operation(http.MethodPost, "/api/shop/orders/{orderNo}/view", "viewOrder", "查看订单详情", tagShop),
		func(ctx context.Context, in *orderInput) (*struct{ Body OrderDTO }, error) {
			view, err := h.svc.ViewOrder(ctx, h.access(ctx, in.OrderNo, in.Body))
			if err != nil {
				return nil, err
			}
			return &struct{ Body OrderDTO }{toOrderDTO(view)}, nil
		})

	register(api, operation(http.MethodPost, "/api/shop/orders/{orderNo}/cancel", "cancelOrder", "取消待支付订单", tagShop),
		func(ctx context.Context, in *orderInput) (*okOutput, error) {
			return ok(), h.svc.CancelOrder(ctx, h.access(ctx, in.OrderNo, in.Body))
		})

	register(api, operation(http.MethodPost, "/api/shop/orders/{orderNo}/claim", "claimOrder", "把游客订单归入当前账号", tagAccount),
		func(ctx context.Context, in *orderInput) (*okOutput, error) {
			b, _ := buyer(ctx)
			return ok(), h.svc.ClaimOrder(ctx, b.ID, h.access(ctx, in.OrderNo, in.Body))
		})

	register(api, operation(http.MethodPost, "/api/shop/orders/{orderNo}/items/{itemId}/cases", "openCase", "申请售后", tagShop),
		func(ctx context.Context, in *struct {
			OrderNo string `path:"orderNo"`
			ItemID  int64  `path:"itemId"`
			Body    struct {
				GuestCredentials
				Reason string `json:"reason"`
			}
		}) (*struct{ Body CaseDTO }, error) {
			c, err := h.svc.OpenCase(ctx, h.access(ctx, in.OrderNo, in.Body.GuestCredentials), in.ItemID, in.Body.Reason)
			if err != nil {
				return nil, err
			}
			return &struct{ Body CaseDTO }{toCaseDTO(c)}, nil
		})

	register(api, operation(http.MethodPost, "/api/shop/mock-pay/{orderNo}", "mockPay", "模拟支付成功（仅 PAYMENT_DRIVER=mock）", tagShop),
		func(ctx context.Context, in *struct {
			OrderNo string `path:"orderNo"`
		}) (*okOutput, error) {
			return ok(), h.svc.MockPay(ctx, in.OrderNo)
		})

	// ---- 买家账号 ----

	register(api, operation(http.MethodGet, "/api/shop/session", "getBuyerSession", "当前买家会话", tagAccount),
		func(ctx context.Context, _ *empty) (*struct{ Body buyerSessionDTO }, error) {
			b, ok := buyer(ctx)
			if !ok {
				return &struct{ Body buyerSessionDTO }{}, nil
			}
			return &struct{ Body buyerSessionDTO }{buyerSessionDTO{
				Authenticated: true, Email: b.Email, CSRFToken: h.svc.BuyerCSRFToken(buyerToken(ctx)),
			}}, nil
		})

	register(api, operation(http.MethodPost, "/api/shop/auth/code", "requestBuyerCode", "发送邮箱验证码", tagAccount),
		func(ctx context.Context, in *struct {
			Body struct {
				Purpose    string `json:"purpose" enum:"register,reset"`
				Email      string `json:"email"`
				HumanToken string `json:"humanToken,omitempty"`
			}
		}) (*okOutput, error) {
			return ok(), h.svc.RequestCode(ctx, service.ChallengePurpose(in.Body.Purpose), in.Body.Email, in.Body.HumanToken, clientIP(ctx))
		})

	type credentialsBody struct {
		Email    string `json:"email"`
		Code     string `json:"code" doc:"邮箱验证码"`
		Password string `json:"password"`
	}
	register(api, operation(http.MethodPost, "/api/shop/auth/register", "registerBuyer", "注册", tagAccount),
		func(ctx context.Context, in *struct{ Body credentialsBody }) (*buyerSessionOutput, error) {
			token, b, err := h.svc.RegisterBuyer(ctx, in.Body.Email, in.Body.Code, in.Body.Password, clientIP(ctx))
			if err != nil {
				return nil, err
			}
			return h.buyerSession(token, b), nil
		})

	register(api, operation(http.MethodPost, "/api/shop/auth/reset", "resetBuyerPassword", "重置密码", tagAccount),
		func(ctx context.Context, in *struct{ Body credentialsBody }) (*okOutput, error) {
			return ok(), h.svc.ResetBuyerPassword(ctx, in.Body.Email, in.Body.Code, in.Body.Password, clientIP(ctx))
		})

	register(api, operation(http.MethodPost, "/api/shop/auth/login", "loginBuyer", "登录", tagAccount),
		func(ctx context.Context, in *struct {
			Body struct {
				Email    string `json:"email"`
				Password string `json:"password"`
			}
		}) (*buyerSessionOutput, error) {
			token, b, err := h.svc.LoginBuyer(ctx, in.Body.Email, in.Body.Password, clientIP(ctx))
			if err != nil {
				return nil, err
			}
			return h.buyerSession(token, b), nil
		})

	register(api, operation(http.MethodPost, "/api/shop/auth/logout", "logoutBuyer", "退出登录", tagAccount),
		func(ctx context.Context, _ *empty) (*buyerSessionOutput, error) {
			if err := h.svc.LogoutBuyer(ctx, buyerToken(ctx)); err != nil {
				return nil, err
			}
			return &buyerSessionOutput{SetCookie: []http.Cookie{h.cookies.clearBuyer()}}, nil
		})

	type buyerOrdersOutput struct {
		Body struct {
			Items []buyerOrderDTO `json:"items"`
			Total int             `json:"total"`
		}
	}
	register(api, operation(http.MethodGet, "/api/shop/account/orders", "listBuyerOrders", "我的订单", tagAccount),
		func(ctx context.Context, in *PageQuery) (*buyerOrdersOutput, error) {
			b, ok := buyer(ctx)
			if !ok {
				return nil, domain.Errorf(domain.CodeUnauthenticated, "请先登录")
			}
			rows, total, err := h.svc.ListBuyerOrders(ctx, b.ID, in.page())
			if err != nil {
				return nil, err
			}
			out := &buyerOrdersOutput{}
			out.Body.Total = total
			out.Body.Items = make([]buyerOrderDTO, 0, len(rows))
			for _, r := range rows {
				out.Body.Items = append(out.Body.Items, buyerOrderDTO{
					OrderNo: r.OrderNo, Status: string(r.Status), TotalCents: int64(r.Total), Summary: r.Summary, CreatedAt: r.CreatedAt,
				})
			}
			return out, nil
		})
}
