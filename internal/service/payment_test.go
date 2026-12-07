package service_test

import (
	"strings"
	"testing"

	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/payment"
	"liteshop/internal/service"
)

func TestWebhookVerifiesSignatureAndIsIdempotent(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(1999, 3)
	order := e.checkout("pay@example.com", item(sku, 2))

	// 签名错误：拒绝，订单不变。
	forged := payment.BuildNotifyBody("wrong-token", order.OrderNo, "T"+order.OrderNo, 3998, payment.StatusPaid)
	if ok, err := e.svc.HandleWebhook(e.ctx, payment.ChannelLitePay, forged); ok || err != nil {
		t.Fatalf("伪造回调应被拒绝: %v %v", ok, err)
	}
	// 报文被篡改（金额改小）：签名不再匹配。
	tampered := []byte(strings.Replace(string(payment.BuildNotifyBody(gatewayToken, order.OrderNo, "T"+order.OrderNo, 3998, payment.StatusPaid)), "39.98", "0.01", 1))
	if ok, _ := e.svc.HandleWebhook(e.ctx, payment.ChannelLitePay, tampered); ok {
		t.Fatal("篡改过的回调应被拒绝")
	}
	// 模拟网关的令牌是公开的：驱动不是 mock 时不接受它的回调。
	mock := payment.BuildNotifyBody(payment.MockToken, order.OrderNo, "T"+order.OrderNo, 3998, payment.StatusPaid)
	if ok, err := e.svc.HandleWebhook(e.ctx, payment.ChannelMock, mock); ok || err == nil {
		t.Fatalf("非 mock 驱动下应拒绝 mock 回调: %v %v", ok, err)
	}
	// 非「已支付」状态：确认收到但不推进订单。
	waiting := payment.BuildNotifyBody(gatewayToken, order.OrderNo, "T"+order.OrderNo, 3998, 1)
	if ok, err := e.svc.HandleWebhook(e.ctx, payment.ChannelLitePay, waiting); !ok || err != nil {
		t.Fatalf("等待中的回调应被确认: %v %v", ok, err)
	}
	// 金额不符：不发货，告警。
	if ok, err := e.notify(order.OrderNo, 100); !ok || err != nil {
		t.Fatalf("金额不符的回调: %v %v", ok, err)
	}
	e.wantStatus(order.OrderNo, domain.OrderAwaitingPayment)
	e.wantCards(sku.skuID, 1, 2, 0)
	if e.alertCount(jobs.AlertOrderNeedsReview) != 1 {
		t.Fatal("金额不符应告警")
	}

	// 正确的回调：支付、发卡、完结。
	e.pay(order.OrderNo, 3998)
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
	e.wantCards(sku.skuID, 1, 0, 2)

	// 重放：确认但不重复发货。
	for range 3 {
		e.pay(order.OrderNo, 3998)
	}
	e.wantCards(sku.skuID, 1, 0, 2)
	if n := e.jobCount("delivery_email"); n != 1 {
		t.Fatalf("交付邮件任务 %d 个，期望 1 个", n)
	}

	view, err := e.svc.ViewOrder(e.ctx, guest(order.OrderNo, "pay@example.com", order.QueryPassword, e.ip()))
	if err != nil {
		t.Fatal(err)
	}
	content := view.Items[0].Content
	if !view.Items[0].Delivered || strings.Count(content, "CARD-") != 2 || !strings.HasPrefix(content, "【") {
		t.Fatalf("交付内容不符: %q", content)
	}
	// 交付内容与卡密在库里都是密文。
	var leaked int
	if err := e.pool.QueryRow(e.ctx, `SELECT (SELECT count(*) FROM deliveries WHERE content_enc LIKE '%CARD-%') + (SELECT count(*) FROM cards WHERE content_enc LIKE '%CARD-%')`).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatalf("库中出现明文卡密: %d %v", leaked, err)
	}

	var outcomes []string
	rows, err := e.pool.Query(e.ctx, "SELECT outcome FROM notify_logs ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var o string
		if err := rows.Scan(&o); err != nil {
			t.Fatal(err)
		}
		outcomes = append(outcomes, o)
	}
	want := "bad_signature,bad_signature,ignored_status,amount_mismatch,paid,duplicate,duplicate,duplicate"
	if got := strings.Join(outcomes, ","); got != want {
		t.Fatalf("回调日志 = %s\n期望 %s", got, want)
	}
}

func TestWebhookSurvivesTokenRotation(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(500, 1)
	order := e.checkout("rot@example.com", item(sku, 1))

	settings, err := e.svc.AdminSettings(e.ctx, e.owner)
	if err != nil {
		t.Fatal(err)
	}
	rotated := "rotated-token"
	if _, err := e.svc.SaveLitePaySettings(e.ctx, e.owner, settings.LitePayVersion, settings.LitePay, service.SecretInput{Value: &rotated}); err != nil {
		t.Fatal(err)
	}
	// 旧订单的回调仍用建单时的令牌签名，轮换后照常验签。
	e.pay(order.OrderNo, 500)
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
}

func TestCancelWaitsForGatewayConfirmation(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(300, 2)
	manual := e.manualSku(200, 4)
	order := e.checkout("cancel@example.com", item(sku, 2), item(manual, 3))
	access := guest(order.OrderNo, "cancel@example.com", order.QueryPassword, e.ip())

	if err := e.svc.CancelOrder(e.ctx, access); err != nil {
		t.Fatal(err)
	}
	// 买家点了取消，但网关尚未确认：库存必须继续锁着。
	e.wantStatus(order.OrderNo, domain.OrderCancelling)
	e.wantCards(sku.skuID, 0, 2, 0)
	if e.manualStock(manual) != 1 {
		t.Fatal("网关确认前不应归还人工库存")
	}
	if n := e.jobCount("cancel_gateway_payment"); n != 1 {
		t.Fatalf("撤单任务 %d 个，期望 1 个", n)
	}
	// 重复取消是幂等的，不会再入队。
	if err := e.svc.CancelOrder(e.ctx, access); err != nil {
		t.Fatal(err)
	}
	if n := e.jobCount("cancel_gateway_payment"); n != 1 {
		t.Fatalf("重复取消后撤单任务 %d 个，期望 1 个", n)
	}

	// 网关未确认：任务报错等待重试，订单与库存不变。
	e.gateway.onCancel(func(string, string) payment.CancelResult {
		return payment.CancelResult{Kind: payment.CancelFailed, Message: "502"}
	})
	if err := e.svc.ProcessGatewayCancel(e.ctx, order.OrderNo, false); err == nil {
		t.Fatal("网关未确认时应返回错误以便重试")
	}
	e.wantStatus(order.OrderNo, domain.OrderCancelling)
	e.wantCards(sku.skuID, 0, 2, 0)

	// 网关确认关闭：关单并释放全部库存。
	e.gateway.onCancel(nil)
	if err := e.svc.ProcessGatewayCancel(e.ctx, order.OrderNo, false); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(order.OrderNo, domain.OrderClosed)
	e.wantCards(sku.skuID, 2, 0, 0)
	if e.manualStock(manual) != 4 {
		t.Fatalf("人工库存 = %d，期望归还到 4", e.manualStock(manual))
	}
	if view := e.adminOrder(order.OrderNo); view.CloseReason != "买家取消" || view.Payments[0].Status != "expired" {
		t.Fatalf("关单信息不符: %q %+v", view.CloseReason, view.Payments)
	}
	// 关单后任务再跑一次是空操作。
	if err := e.svc.ProcessGatewayCancel(e.ctx, order.OrderNo, true); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(order.OrderNo, domain.OrderClosed)
}

func TestCancelEscalatesToReview(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(300, 3)

	// 网关表示交易状态存疑（可能已支付）：转人工，库存保留。
	doubtful := e.checkout("r1@example.com", item(sku, 1))
	if err := e.svc.AdminCancelOrder(e.ctx, e.owner, doubtful.OrderNo); err != nil {
		t.Fatal(err)
	}
	e.gateway.onCancel(func(string, string) payment.CancelResult {
		return payment.CancelResult{Kind: payment.CancelNeedsReview, Message: "already paid"}
	})
	if err := e.svc.ProcessGatewayCancel(e.ctx, doubtful.OrderNo, false); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(doubtful.OrderNo, domain.OrderNeedsReview)

	// 多次重试仍无法确认：最后一次转人工而不是无限重试。
	stuck := e.checkout("r2@example.com", item(sku, 1))
	if err := e.svc.AdminCancelOrder(e.ctx, e.owner, stuck.OrderNo); err != nil {
		t.Fatal(err)
	}
	e.gateway.onCancel(func(string, string) payment.CancelResult {
		return payment.CancelResult{Kind: payment.CancelFailed, Message: "timeout"}
	})
	if err := e.svc.ProcessGatewayCancel(e.ctx, stuck.OrderNo, true); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(stuck.OrderNo, domain.OrderNeedsReview)
	e.wantCards(sku.skuID, 1, 2, 0)
	if n := e.alertCount(jobs.AlertOrderNeedsReview); n != 2 {
		t.Fatalf("待核实告警 %d 条，期望 2 条", n)
	}

	// 人工核实：一张确认已收款（发货），一张确认未收款（关单释放）。
	view := e.adminOrder(doubtful.OrderNo)
	err := e.svc.ResolveReview(e.ctx, e.owner, doubtful.OrderNo, view.Version-1, service.ReviewConfirmPaid, "网关后台确认已收款")
	wantCode(t, err, domain.CodeVersionConflict)
	if err := e.svc.ResolveReview(e.ctx, e.owner, doubtful.OrderNo, view.Version, service.ReviewConfirmPaid, "网关后台确认已收款"); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(doubtful.OrderNo, domain.OrderCompleted)

	view = e.adminOrder(stuck.OrderNo)
	if err := e.svc.ResolveReview(e.ctx, e.owner, stuck.OrderNo, view.Version, service.ReviewClose, "网关后台确认未支付"); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(stuck.OrderNo, domain.OrderClosed)
	e.wantCards(sku.skuID, 2, 0, 1)

	err = e.svc.ResolveReview(e.ctx, e.owner, stuck.OrderNo, view.Version+1, service.ReviewClose, "重复处理")
	wantCode(t, err, domain.CodeInvalidTransition)
}

func TestPaymentArrivingWhileCancellingWins(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(300, 1)
	order := e.checkout("race@example.com", item(sku, 1))
	if err := e.svc.AdminCancelOrder(e.ctx, e.owner, order.OrderNo); err != nil {
		t.Fatal(err)
	}
	// 撤单请求在途时买家付款成功：回调在网关应答之前落库。
	e.gateway.onCancel(func(string, string) payment.CancelResult {
		e.pay(order.OrderNo, 300)
		return payment.CancelResult{Kind: payment.CancelNeedsReview, Message: "paid"}
	})
	if err := e.svc.ProcessGatewayCancel(e.ctx, order.OrderNo, false); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
	e.wantCards(sku.skuID, 0, 0, 1)
}

func TestLatePaymentOnClosedOrder(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(800, 1)
	old := e.checkout("late@example.com", item(sku, 1))
	if err := e.svc.AdminCancelOrder(e.ctx, e.owner, old.OrderNo); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.ProcessGatewayCancel(e.ctx, old.OrderNo, false); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(old.OrderNo, domain.OrderClosed)

	// 释放出的库存被新订单买走。
	fresh := e.checkout("other@example.com", item(sku, 1))
	e.pay(fresh.OrderNo, 800)
	e.wantStatus(fresh.OrderNo, domain.OrderCompleted)

	// 旧订单的款项迟到：不能再发货、不能复活订单，只记为迟到款并告警。
	e.pay(old.OrderNo, 800)
	e.pay(old.OrderNo, 800) // 重放不重复告警
	e.wantStatus(old.OrderNo, domain.OrderClosed)
	e.wantCards(sku.skuID, 0, 0, 1)
	view := e.adminOrder(old.OrderNo)
	if view.Payments[0].Status != "late" || view.Items[0].Delivered {
		t.Fatalf("迟到款处理不符: %+v", view.Payments[0])
	}
	if n := e.alertCount(jobs.AlertPaymentLate); n != 1 {
		t.Fatalf("迟到款告警 %d 条，期望 1 条", n)
	}
	list, total, err := e.svc.ListAdminOrders(e.ctx, service.OrderFilter{OnlyReview: true}, service.Page{})
	if err != nil || total != 1 || list[0].OrderNo != old.OrderNo || !list[0].HasLatePayment {
		t.Fatalf("待核实列表应包含迟到款订单: %+v %v", list, err)
	}

	// 迟到款退回：上限是该笔款项金额，登记后核销。
	operator, _ := e.operator("op-late")
	paymentID := view.Payments[0].ID
	_, err = e.svc.RecordRefund(e.ctx, operator, service.RefundInput{OrderNo: old.OrderNo, PaymentID: &paymentID, Amount: 800, ExternalRef: "0xlate", Reason: "迟到款原路退回"})
	wantCode(t, err, domain.CodeForbidden)
	_, err = e.svc.RecordRefund(e.ctx, e.owner, service.RefundInput{OrderNo: old.OrderNo, PaymentID: &paymentID, Amount: 801, ExternalRef: "0xlate", Reason: "迟到款原路退回"})
	wantCode(t, err, domain.CodeInvalidInput)
	if _, err := e.svc.RecordRefund(e.ctx, e.owner, service.RefundInput{OrderNo: old.OrderNo, PaymentID: &paymentID, Amount: 800, ExternalRef: "0xlate", Reason: "迟到款原路退回"}); err != nil {
		t.Fatal(err)
	}
	// 已关闭的订单没有正常收款，不能登记普通退款。
	_, err = e.svc.RecordRefund(e.ctx, e.owner, service.RefundInput{OrderNo: old.OrderNo, Amount: 1, ExternalRef: "0xnormal", Reason: "x"})
	wantCode(t, err, domain.CodeConflict)

	if err := e.svc.ReviewLatePayment(e.ctx, e.owner, paymentID, "已原路退回"); err != nil {
		t.Fatal(err)
	}
	wantCode(t, e.svc.ReviewLatePayment(e.ctx, e.owner, paymentID, "再次核销"), domain.CodeConflict)
	if _, total, _ := e.svc.ListAdminOrders(e.ctx, service.OrderFilter{OnlyReview: true}, service.Page{}); total != 0 {
		t.Fatalf("核销后待核实列表应为空，实际 %d", total)
	}
}

func TestSweepExpiredAndStalledOrders(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(100, 3)
	expired := e.checkout("s1@example.com", item(sku, 1))
	active := e.checkout("s2@example.com", item(sku, 1))

	// 进程在联系网关前后崩溃：订单停在建单阶段。
	e.gateway.onCreate(func(payment.CreateInput) payment.CreateOutcome { panic("进程崩溃") })
	func() {
		defer func() { _ = recover() }()
		_, _ = e.svc.Checkout(e.ctx, e.checkoutInput("s3@example.com", item(sku, 1)))
	}()
	e.gateway.onCreate(nil)
	var stalled string
	if err := e.pool.QueryRow(e.ctx, "SELECT order_no FROM orders WHERE status = 'awaiting_payment_init'").Scan(&stalled); err != nil {
		t.Fatal(err)
	}

	// 宽限期内不动它。
	if result, err := e.svc.SweepExpiredOrders(e.ctx); err != nil || result.Expired != 0 || result.Stalled != 0 {
		t.Fatalf("不应清扫任何订单: %+v %v", result, err)
	}

	e.exec("UPDATE orders SET expires_at = now() - interval '1 second' WHERE order_no = $1", expired.OrderNo)
	e.exec("UPDATE orders SET created_at = now() - interval '5 minutes' WHERE order_no = $1", stalled)
	result, err := e.svc.SweepExpiredOrders(e.ctx)
	if err != nil || result.Expired != 1 || result.Stalled != 1 {
		t.Fatalf("清扫结果 = %+v %v", result, err)
	}
	e.wantStatus(expired.OrderNo, domain.OrderCancelling)
	e.wantStatus(active.OrderNo, domain.OrderAwaitingPayment)
	e.wantStatus(stalled, domain.OrderNeedsReview)
	e.wantCards(sku.skuID, 0, 3, 0) // 超时与中断的订单都还占着库存，等网关或人工确认

	// 再扫一遍不会重复处理。
	if result, err := e.svc.SweepExpiredOrders(e.ctx); err != nil || result.Expired != 0 || result.Stalled != 0 {
		t.Fatalf("重复清扫: %+v %v", result, err)
	}
	if err := e.svc.ProcessGatewayCancel(e.ctx, expired.OrderNo, false); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(expired.OrderNo, domain.OrderClosed)
	if view := e.adminOrder(expired.OrderNo); view.CloseReason != "支付超时" {
		t.Fatalf("关单原因 = %q", view.CloseReason)
	}
	e.wantCards(sku.skuID, 1, 2, 0)
}

func TestMixedOrderFulfillment(t *testing.T) {
	e := newEnv(t)
	auto := e.autoSku(1000, 2)
	manual := e.manualSku(2500, 5, "充值账号", "区服")
	withFields := item(manual, 1)
	withFields.InputValues = map[string]string{"充值账号": "player-1", "区服": "亚服"}
	order := e.checkout("mix@example.com", item(auto, 2), withFields)
	if order.Total != 4500 {
		t.Fatalf("总额 = %d", order.Total)
	}

	e.pay(order.OrderNo, 4500)
	// 自动部分立即发卡；人工部分未交付前订单停在 paid。
	e.wantStatus(order.OrderNo, domain.OrderPaid)
	e.wantCards(auto.skuID, 0, 0, 2)
	if e.alertCount(jobs.AlertPaidUndelivered) != 1 {
		t.Fatal("应提醒有待人工交付的订单")
	}

	queue, total, err := e.svc.ManualQueue(e.ctx, service.Page{})
	if err != nil || total != 1 || queue[0].OrderNo != order.OrderNo || queue[0].InputValues["充值账号"] != "player-1" {
		t.Fatalf("人工交付队列不符: %+v %v", queue, err)
	}
	view := e.adminOrder(order.OrderNo)
	var autoItem, manualItem service.OrderItemView
	for _, it := range view.Items {
		if it.Fulfillment == domain.FulfillAuto {
			autoItem = it
		} else {
			manualItem = it
		}
	}
	if !autoItem.Delivered || manualItem.Delivered {
		t.Fatalf("交付状态不符: %+v", view.Items)
	}

	operator, _ := e.operator("op-fulfill")
	wantCode(t, e.svc.FulfillItem(e.ctx, operator, order.OrderNo, autoItem.ID, "x"), domain.CodeConflict)
	if err := e.svc.FulfillItem(e.ctx, operator, order.OrderNo, manualItem.ID, "已为 player-1 充值到账"); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
	// 完结后不能重复交付。
	wantCode(t, e.svc.FulfillItem(e.ctx, operator, order.OrderNo, manualItem.ID, "again"), domain.CodeInvalidTransition)
	if n := e.jobCount("delivery_email"); n != 2 {
		t.Fatalf("交付邮件任务 %d 个，期望 2 个", n)
	}
	if e.manualStock(manual) != 4 {
		t.Fatalf("人工库存 = %d，期望 4", e.manualStock(manual))
	}
	if _, total, _ := e.svc.ManualQueue(e.ctx, service.Page{}); total != 0 {
		t.Fatal("交付后队列应为空")
	}
}

func TestRetryDeliveryAfterRestock(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(100, 2)
	order := e.checkout("short@example.com", item(sku, 2))
	// 模拟历史数据异常：锁定的卡密在支付前丢失了一张。
	e.exec("DELETE FROM cards WHERE id = (SELECT min(id) FROM cards WHERE status = 'reserved')")

	e.pay(order.OrderNo, 200)
	// 宁可整行不发，也不部分交付。
	e.wantStatus(order.OrderNo, domain.OrderPaid)
	e.wantCards(sku.skuID, 0, 1, 0)
	list, total, err := e.svc.ListAdminOrders(e.ctx, service.OrderFilter{OnlyShortStock: true}, service.Page{})
	if err != nil || total != 1 || !list[0].ShortStock {
		t.Fatalf("缺货订单列表: %+v %v", list, err)
	}

	if _, err := e.svc.ImportCards(e.ctx, e.owner, sku.skuID, "补货", "RESTOCK-1\nRESTOCK-2"); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.RetryDelivery(e.ctx, e.owner, order.OrderNo); err != nil {
		t.Fatal(err)
	}
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
	e.wantCards(sku.skuID, 1, 0, 2)
}
