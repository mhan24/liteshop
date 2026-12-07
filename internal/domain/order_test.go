package domain

import (
	"errors"
	"testing"
)

var allStatuses = []OrderStatus{OrderAwaitingPaymentInit, OrderAwaitingPayment, OrderCancelling, OrderNeedsReview, OrderPaid, OrderCompleted, OrderClosed}

func TestOrderTransitionsMatchTheStateDiagram(t *testing.T) {
	allowed := map[[2]OrderStatus]bool{
		{OrderAwaitingPaymentInit, OrderAwaitingPayment}: true, // 网关建单成功
		{OrderAwaitingPaymentInit, OrderNeedsReview}:     true, // 网关超时/结果未知
		{OrderAwaitingPaymentInit, OrderClosed}:          true, // 网关明确拒单
		{OrderAwaitingPaymentInit, OrderPaid}:            true, // 建单响应丢失但回调先到
		{OrderAwaitingPayment, OrderPaid}:                true,
		{OrderAwaitingPayment, OrderCancelling}:          true,
		{OrderCancelling, OrderClosed}:                   true,
		{OrderCancelling, OrderNeedsReview}:              true,
		{OrderCancelling, OrderPaid}:                     true, // 关单期间收到有效付款
		{OrderNeedsReview, OrderPaid}:                    true,
		{OrderNeedsReview, OrderClosed}:                  true,
		{OrderPaid, OrderCompleted}:                      true,
	}
	for _, from := range allStatuses {
		for _, to := range allStatuses {
			want := allowed[[2]OrderStatus{from, to}]
			if got := CanTransition(from, to); got != want {
				t.Errorf("%s → %s: 得到 %v，期望 %v", from, to, got, want)
			}
		}
	}
}

func TestStockIsOnlyReleasedThroughClosed(t *testing.T) {
	// 待付款订单不能直接关闭：必须先经 cancelling 等网关确认，否则买家可能付了款却没货。
	if CanTransition(OrderAwaitingPayment, OrderClosed) {
		t.Error("awaiting_payment 不允许直接进入 closed")
	}
	for _, s := range allStatuses {
		if s.HoldsStock() == (s == OrderClosed) {
			t.Errorf("%s 的库存占用判断有误", s)
		}
		if s.Terminal() && len(orderTransitions[s]) != 0 {
			t.Errorf("终态 %s 不应有后继状态", s)
		}
		if !s.Valid() {
			t.Errorf("%s 应为已知状态", s)
		}
	}
	if OrderStatus("pending").Valid() {
		t.Error("旧版状态名不应被接受")
	}
}

func TestCheckTransitionError(t *testing.T) {
	if err := CheckTransition(OrderAwaitingPayment, OrderPaid); err != nil {
		t.Fatal(err)
	}
	var de *Error
	if err := CheckTransition(OrderClosed, OrderPaid); !errors.As(err, &de) || de.Code != CodeInvalidTransition {
		t.Fatalf("应返回 INVALID_TRANSITION: %v", err)
	}
}

func TestErrorHelpers(t *testing.T) {
	base := FieldError("email", "请输入有效的邮箱")
	if base.Code != CodeInvalidInput || base.Fields["email"] == "" {
		t.Fatalf("字段错误不符: %+v", base)
	}
	withMeta := base.WithMeta("orderNo", "LS1")
	if withMeta.Meta["orderNo"] != "LS1" || base.Meta != nil {
		t.Error("WithMeta 应返回副本而不修改原值")
	}
	if (Actor{Role: RoleOperator}).RequireOwner() == nil || (Actor{Role: RoleOwner}).RequireOwner() != nil {
		t.Error("店主权限判断有误")
	}
}
