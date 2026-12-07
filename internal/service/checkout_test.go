package service_test

import (
	"strings"
	"sync"
	"testing"

	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/payment"
	"liteshop/internal/service"
)

func TestCheckoutReservesStockAndReplaysByIdempotencyKey(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(1250, 3)

	in := e.checkoutInput("Buyer@Example.com", item(sku, 2))
	first, err := e.svc.Checkout(e.ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status != domain.OrderAwaitingPayment || first.Total != 2500 || len(first.QueryPassword) != 8 ||
		first.PaymentURL == "" || first.ExpiresAt == nil || first.Replayed {
		t.Fatalf("下单结果不符: %+v", first)
	}
	e.wantCards(sku.skuID, 1, 2, 0)

	// 同一幂等键重放：同一订单、同一查单密码，不再扣库存、不再联系网关。
	in.ClientIP = e.ip()
	again, err := e.svc.Checkout(e.ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if !again.Replayed || again.OrderNo != first.OrderNo || again.QueryPassword != first.QueryPassword || again.PaymentURL != first.PaymentURL {
		t.Fatalf("重放结果不符: %+v", again)
	}
	e.wantCards(sku.skuID, 1, 2, 0)
	if n := e.gateway.creates.Load(); n != 1 {
		t.Fatalf("网关建单次数 = %d，期望 1", n)
	}

	// 同一幂等键、不同内容：冲突。
	in.Items = []service.CheckoutItem{item(sku, 1)}
	_, err = e.svc.Checkout(e.ctx, in)
	wantCode(t, err, domain.CodeCheckoutConflict)

	// 邮箱被规范化；游客凭查单密码能看到订单。
	view, err := e.svc.ViewOrder(e.ctx, guest(first.OrderNo, "buyer@example.com", strings.ToLower(first.QueryPassword), e.ip()))
	if err != nil || view.Email != "buyer@example.com" || len(view.Items) != 1 || view.Items[0].Delivered {
		t.Fatalf("游客查单: %+v %v", view, err)
	}
}

func TestCheckoutRejectsChangedCatalog(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(1000, 5)
	manual := e.manualSku(500, 5, "充值账号")

	stale := item(sku, 1)
	stale.UnitPrice = 900
	_, err := e.svc.Checkout(e.ctx, e.checkoutInput("a@example.com", stale))
	wantCode(t, err, domain.CodePriceChanged)

	_, err = e.svc.Checkout(e.ctx, e.checkoutInput("a@example.com", item(manual, 1)))
	wantCode(t, err, domain.CodeFieldsChanged)

	withBlank := item(manual, 1)
	withBlank.InputValues = map[string]string{"充值账号": "  "}
	_, err = e.svc.Checkout(e.ctx, e.checkoutInput("a@example.com", withBlank))
	wantCode(t, err, domain.CodeInvalidInput)

	_, err = e.svc.Checkout(e.ctx, e.checkoutInput("a@example.com", item(sku, 6)))
	wantCode(t, err, domain.CodeOutOfStock)

	// 多商品购物车里只要有一行不满足，其它行的库存也不能被占用。
	_, err = e.svc.Checkout(e.ctx, e.checkoutInput("a@example.com", item(sku, 2), stale2(manual)))
	wantCode(t, err, domain.CodeFieldsChanged)
	e.wantCards(sku.skuID, 5, 0, 0)

	product, _, err := e.svc.GetAdminProduct(e.ctx, sku.productID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.UpdateProduct(e.ctx, e.owner, product.ID, product.Version, service.ProductInput{
		Slug: product.Slug, Name: product.Name, Status: "off",
	}); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.Checkout(e.ctx, e.checkoutInput("a@example.com", item(sku, 1)))
	wantCode(t, err, domain.CodeProductUnavailable)
}

func stale2(s seeded) service.CheckoutItem {
	it := item(s, 1)
	it.InputValues = map[string]string{"别的字段": "x"}
	return it
}

func TestConcurrentCheckoutNeverOversells(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(100, 5)
	manual := e.manualSku(100, 3)

	const buyers = 20
	var wg sync.WaitGroup
	results := make([]error, buyers)
	manualResults := make([]error, buyers)
	for i := range buyers {
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, results[i] = e.svc.Checkout(e.ctx, e.checkoutInput("c@example.com", item(sku, 1)))
		}()
		go func() {
			defer wg.Done()
			_, manualResults[i] = e.svc.Checkout(e.ctx, e.checkoutInput("c@example.com", item(manual, 1)))
		}()
	}
	wg.Wait()

	count := func(errs []error) (ok int) {
		for _, err := range errs {
			if err == nil {
				ok++
			} else {
				wantCode(t, err, domain.CodeOutOfStock)
			}
		}
		return ok
	}
	if ok := count(results); ok != 5 {
		t.Fatalf("自动发卡成功 %d 单，期望恰好 5 单", ok)
	}
	if ok := count(manualResults); ok != 3 {
		t.Fatalf("人工交付成功 %d 单，期望恰好 3 单", ok)
	}
	e.wantCards(sku.skuID, 0, 5, 0)
	if got := e.manualStock(manual); got != 0 {
		t.Fatalf("人工库存 = %d，期望 0", got)
	}
}

func TestOverlappingCartsDoNotDeadlock(t *testing.T) {
	e := newEnv(t)
	a := e.autoSku(100, 40)
	b := e.manualSku(100, 40)

	var wg sync.WaitGroup
	errs := make([]error, 30)
	for i := range errs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			items := []service.CheckoutItem{item(a, 1), item(b, 1)}
			if i%2 == 1 {
				items[0], items[1] = items[1], items[0]
			}
			_, errs[i] = e.svc.Checkout(e.ctx, e.checkoutInput("d@example.com", items...))
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatalf("重叠购物车并发下单失败: %v", err)
		}
	}
	e.wantCards(a.skuID, 10, 30, 0)
	if got := e.manualStock(b); got != 10 {
		t.Fatalf("人工库存 = %d，期望 10", got)
	}
}

func TestGatewayCreateOutcomes(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(100, 2)

	// 明确拒绝：关单、释放库存，且同一幂等键可以重试出新订单。
	e.gateway.onCreate(func(payment.CreateInput) payment.CreateOutcome {
		return payment.CreateOutcome{Kind: payment.CreateRejected, Message: "amount too small"}
	})
	in := e.checkoutInput("e@example.com", item(sku, 1))
	_, err := e.svc.Checkout(e.ctx, in)
	rejected := wantCode(t, err, domain.CodePaymentUnavailable)
	e.wantStatus(rejected.Meta["orderNo"], domain.OrderClosed)
	e.wantCards(sku.skuID, 2, 0, 0)

	e.gateway.onCreate(nil)
	retry, err := e.svc.Checkout(e.ctx, in)
	if err != nil || retry.Replayed || retry.OrderNo == rejected.Meta["orderNo"] {
		t.Fatalf("拒绝后用同一幂等键重试应创建新订单: %+v %v", retry, err)
	}

	// 结果未知：保留库存，转人工核实并告警。
	e.gateway.onCreate(func(payment.CreateInput) payment.CreateOutcome {
		return payment.CreateOutcome{Kind: payment.CreateUnknown, Message: "timeout"}
	})
	unknown := e.checkout("e@example.com", item(sku, 1))
	if unknown.Status != domain.OrderNeedsReview {
		t.Fatalf("建单结果未知时状态 = %s", unknown.Status)
	}
	e.wantCards(sku.skuID, 0, 2, 0)
	if e.alertCount(jobs.AlertOrderNeedsReview) != 1 {
		t.Fatal("应入队一条待核实告警")
	}
	if view := e.adminOrder(unknown.OrderNo); !strings.Contains(view.ReviewReason, "timeout") {
		t.Fatalf("核实原因 = %q", view.ReviewReason)
	}
}

func TestCallbackBeforeCreateResponse(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(700, 1)

	// 网关在返回建单响应之前就推送了「已支付」回调。
	e.gateway.onCreate(func(in payment.CreateInput) payment.CreateOutcome {
		if ok, err := e.notify(in.OrderNo, in.Amount); err != nil || !ok {
			t.Errorf("提前到达的回调未被受理: %v %v", ok, err)
		}
		return created(in.OrderNo)
	})
	result := e.checkout("f@example.com", item(sku, 1))
	if result.Status != domain.OrderCompleted {
		t.Fatalf("状态 = %s，期望 completed", result.Status)
	}
	e.wantCards(sku.skuID, 0, 0, 1)
	view := e.adminOrder(result.OrderNo)
	if len(view.Payments) != 1 || view.Payments[0].Status != "confirmed" || view.Payments[0].ProviderRef != "T"+result.OrderNo {
		t.Fatalf("支付记录不符: %+v", view.Payments)
	}
}

func TestLowStockAlertFiresOnceWhenCrossingThreshold(t *testing.T) {
	e := newEnv(t)
	if _, err := e.svc.SaveSiteSettings(e.ctx, e.owner, 1, service.SiteSettings{SiteName: "测试小店", LowStockThreshold: 3}); err != nil {
		t.Fatal(err)
	}
	sku := e.autoSku(100, 5)
	e.checkout("g@example.com", item(sku, 1)) // 剩 4
	if n := e.alertCount(jobs.AlertStockLow); n != 0 {
		t.Fatalf("未到阈值不应告警，实际 %d", n)
	}
	e.checkout("g@example.com", item(sku, 1)) // 剩 3：跨过阈值
	e.checkout("g@example.com", item(sku, 1)) // 剩 2：已在阈值之下，不重复提醒
	if n := e.alertCount(jobs.AlertStockLow); n != 1 {
		t.Fatalf("低库存告警 %d 条，期望 1 条", n)
	}
}
