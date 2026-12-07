package service_test

import (
	"strings"
	"testing"

	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/service"
)

func TestSupportCaseLifecycle(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(1000, 2)
	manual := e.manualSku(500, 2)
	order := e.checkout("case@example.com", item(sku, 1), item(manual, 1))
	access := func() service.OrderAccess {
		return guest(order.OrderNo, "case@example.com", order.QueryPassword, e.ip())
	}

	view, err := e.svc.ViewOrder(e.ctx, access())
	if err != nil {
		t.Fatal(err)
	}
	autoItem, manualItem := view.Items[0], view.Items[1]
	if autoItem.Fulfillment != domain.FulfillAuto {
		autoItem, manualItem = manualItem, autoItem
	}

	// 未付款不能申请售后。
	_, err = e.svc.OpenCase(e.ctx, access(), autoItem.ID, "卡密无效")
	wantCode(t, err, domain.CodeConflict)
	e.pay(order.OrderNo, 1500)

	opened, err := e.svc.OpenCase(e.ctx, access(), autoItem.ID, "卡密无效")
	if err != nil {
		t.Fatal(err)
	}
	// 同一订单行同时只能有一张未结工单；别的订单行不受影响。
	_, err = e.svc.OpenCase(e.ctx, access(), autoItem.ID, "再次申请")
	wantCode(t, err, domain.CodeConflict)
	pending, err := e.svc.OpenCase(e.ctx, access(), manualItem.ID, "一直没到账")
	if err != nil {
		t.Fatal(err)
	}
	// 不属于该订单的订单行。
	_, err = e.svc.OpenCase(e.ctx, access(), autoItem.ID+1000, "x")
	wantCode(t, err, domain.CodeNotFound)
	if n := e.alertCount(jobs.AlertSupportCase); n != 2 {
		t.Fatalf("售后告警 %d 条，期望 2 条", n)
	}

	operator, _ := e.operator("support")
	cases, total, err := e.svc.ListCases(e.ctx, "open", service.Page{})
	if err != nil || total != 2 || len(cases) != 2 {
		t.Fatalf("工作台工单: %+v %v", cases, err)
	}

	// 回复：版本推进，旧版本的后续操作被拒绝。
	if err := e.svc.ReplyCase(e.ctx, operator, opened.ID, opened.Version, "请提供报错截图"); err != nil {
		t.Fatal(err)
	}
	wantCode(t, e.svc.ReplyCase(e.ctx, operator, opened.ID, opened.Version, "重复提交"), domain.CodeVersionConflict)

	// 未交付的订单行不能补发。
	wantCode(t, e.svc.SupplementCase(e.ctx, operator, pending.ID, pending.Version, "补发", "NEW"), domain.CodeConflict)

	detail, err := e.svc.GetCase(e.ctx, opened.ID)
	if err != nil || !detail.Delivered || len(detail.Events) != 1 || detail.Events[0].ActorName != "support" {
		t.Fatalf("工单详情不符: %+v %v", detail, err)
	}
	if err := e.svc.SupplementCase(e.ctx, operator, opened.ID, detail.Version, "已更换一张新卡", "NEW-CARD-XYZ"); err != nil {
		t.Fatal(err)
	}
	wantCode(t, e.svc.CloseCase(e.ctx, operator, opened.ID, detail.Version+1, "重复结案"), domain.CodeConflict)

	// 买家能看到回复与补发内容，但看不到操作员名字；补发内容在库里是密文。
	view, err = e.svc.ViewOrder(e.ctx, access())
	if err != nil {
		t.Fatal(err)
	}
	var closed service.CaseView
	for _, c := range view.Cases {
		if c.ID == opened.ID {
			closed = c
		}
	}
	if closed.Status != "closed" || closed.Resolution != "已补发" || len(closed.Events) != 2 ||
		closed.Events[1].Content != "NEW-CARD-XYZ" || closed.Events[0].ActorName != "" {
		t.Fatalf("买家视角的工单不符: %+v", closed)
	}
	var enc string
	if err := e.pool.QueryRow(e.ctx, "SELECT content_enc FROM support_events WHERE content_enc IS NOT NULL").Scan(&enc); err != nil || strings.Contains(enc, "NEW-CARD") {
		t.Fatalf("补发内容应加密: %q %v", enc, err)
	}

	// 结案后可以再次申请。
	if _, err := e.svc.OpenCase(e.ctx, access(), autoItem.ID, "新卡也无效"); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.CloseCase(e.ctx, operator, pending.ID, pending.Version, "已核实到账"); err != nil {
		t.Fatal(err)
	}
}

func TestRefundCaps(t *testing.T) {
	e := newEnv(t)
	a := e.autoSku(1000, 1)
	b := e.autoSku(300, 2)
	order := e.checkout("refund@example.com", item(a, 1), item(b, 2)) // 10.00 + 6.00
	refund := func(in service.RefundInput) error {
		in.OrderNo = order.OrderNo
		if in.Reason == "" {
			in.Reason = "售后退款"
		}
		_, err := e.svc.RecordRefund(e.ctx, e.owner, in)
		return err
	}

	wantCode(t, refund(service.RefundInput{Amount: 100, ExternalRef: "r0"}), domain.CodeConflict) // 未付款
	e.pay(order.OrderNo, 1600)

	view := e.adminOrder(order.OrderNo)
	itemA, itemB := view.Items[0], view.Items[1]
	if itemA.LineTotal != 1000 {
		itemA, itemB = itemB, itemA
	}

	// 订单行退款不能超过该行小计。
	wantCode(t, refund(service.RefundInput{ItemID: &itemB.ID, Amount: 601, ExternalRef: "r1"}), domain.CodeInvalidInput)
	if err := refund(service.RefundInput{ItemID: &itemB.ID, Amount: 400, ExternalRef: "r1"}); err != nil {
		t.Fatal(err)
	}
	// 同一凭证号不能登记两次。
	wantCode(t, refund(service.RefundInput{ItemID: &itemB.ID, Amount: 100, ExternalRef: "r1"}), domain.CodeInvalidInput)
	// 累计不能超过行小计。
	wantCode(t, refund(service.RefundInput{ItemID: &itemB.ID, Amount: 201, ExternalRef: "r2"}), domain.CodeInvalidInput)
	if err := refund(service.RefundInput{ItemID: &itemB.ID, Amount: 200, ExternalRef: "r2"}); err != nil {
		t.Fatal(err)
	}

	// 整单退款与订单行退款共用订单总额上限：已退 6.00，最多再退 10.00。
	wantCode(t, refund(service.RefundInput{Amount: 1001, ExternalRef: "r3"}), domain.CodeInvalidInput)
	if err := refund(service.RefundInput{Amount: 700, ExternalRef: "r3"}); err != nil {
		t.Fatal(err)
	}
	// 行 A 自身还没退过，但订单总额只剩 3.00。
	wantCode(t, refund(service.RefundInput{ItemID: &itemA.ID, Amount: 301, ExternalRef: "r4"}), domain.CodeInvalidInput)

	// 关联工单的退款自动落到工单对应的订单行，并出现在工单详情里。
	opened, err := e.svc.OpenCase(e.ctx, guest(order.OrderNo, "refund@example.com", order.QueryPassword, e.ip()), itemA.ID, "要求退款")
	if err != nil {
		t.Fatal(err)
	}
	wantCode(t, refund(service.RefundInput{ItemID: &itemB.ID, CaseID: &opened.ID, Amount: 100, ExternalRef: "r5"}), domain.CodeInvalidInput)
	if err := refund(service.RefundInput{CaseID: &opened.ID, Amount: 300, ExternalRef: "r5"}); err != nil {
		t.Fatal(err)
	}
	detail, err := e.svc.GetCase(e.ctx, opened.ID)
	if err != nil || len(detail.Refunds) != 1 || detail.Refunds[0].Amount != 300 || *detail.Refunds[0].ItemID != itemA.ID {
		t.Fatalf("工单退款不符: %+v %v", detail.Refunds, err)
	}
	wantCode(t, refund(service.RefundInput{Amount: 1, ExternalRef: "r6"}), domain.CodeInvalidInput) // 已退满

	// 退款是独立账务事实，不改变订单状态；买家看得到金额但看不到凭证号。
	e.wantStatus(order.OrderNo, domain.OrderCompleted)
	buyerView, err := e.svc.ViewOrder(e.ctx, guest(order.OrderNo, "refund@example.com", order.QueryPassword, e.ip()))
	if err != nil || len(buyerView.Refunds) != 4 || buyerView.Refunds[0].ExternalRef != "" {
		t.Fatalf("买家视角退款不符: %+v %v", buyerView.Refunds, err)
	}
	var total int64
	if err := e.pool.QueryRow(e.ctx, "SELECT sum(amount_cents) FROM refunds").Scan(&total); err != nil || total != 1600 {
		t.Fatalf("退款合计 = %d，期望 1600", total)
	}
}
