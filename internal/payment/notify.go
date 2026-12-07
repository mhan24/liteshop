package payment

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"liteshop/internal/domain"
)

var actualAmountPattern = regexp.MustCompile(`^\d+(?:\.\d{1,6})?$`)

// verifyNotify 校验 BEpusdt 风格的回调报文。LitePay 与 Mock 共用同一协议。
//
// 回调字段：trade_id / order_id / amount / actual_amount / token /
// block_transaction_id / status / signature。
func verifyNotify(token string, body []byte) (Notify, error) {
	fail := func(reason string) (Notify, error) { return Notify{}, fmt.Errorf("%w：%s", ErrInvalidNotify, reason) }

	if strings.TrimSpace(token) == "" {
		return fail("缺少验签密钥")
	}
	obj, err := decodeObject(body)
	if err != nil {
		return fail(err.Error())
	}
	given, _ := obj["signature"].(string)
	if given == "" {
		return fail("缺少签名")
	}
	if !equalHex(Sign(obj, token), strings.TrimSpace(given)) {
		return fail("签名校验失败")
	}

	// 以下字段均已受签名保护，再做结构校验。
	status, ok := integerField(obj["status"])
	if !ok {
		return fail("status 无效")
	}
	orderNo, _ := obj["order_id"].(string)
	if !ValidReference(orderNo) {
		return fail("order_id 无效")
	}
	providerRef, _ := obj["trade_id"].(string)
	if !ValidReference(providerRef) {
		return fail("trade_id 无效")
	}

	n := Notify{ProviderRef: providerRef, OrderNo: orderNo, Status: status}

	if raw, present := obj["amount"]; present && raw != nil {
		text, ok := decimalField(raw)
		if !ok {
			return fail("amount 无效")
		}
		cents, err := domain.ParseCents(text)
		if err != nil {
			return fail("amount 无效")
		}
		n.Amount, n.HasAmount = cents, true
	}
	if raw, present := obj["actual_amount"]; present && raw != nil {
		text, ok := decimalField(raw)
		if !ok || !actualAmountPattern.MatchString(text) || strings.Trim(text, "0.") == "" {
			return fail("actual_amount 无效")
		}
		n.ActualAmount = text
	}
	if n.Paid() && (!n.HasAmount || n.ActualAmount == "") {
		return fail("成功回调缺少金额")
	}
	return n, nil
}

// decimalField 取字符串或数值字段的十进制原文。
func decimalField(v any) (string, bool) {
	switch t := v.(type) {
	case string:
		return t, true
	case json.Number:
		return t.String(), true
	}
	return "", false
}

// integerField 接受 JSON 整数或纯数字字符串。
func integerField(v any) (int, bool) {
	text, ok := decimalField(v)
	if !ok || text == "" || len(text) > 9 {
		return 0, false
	}
	for _, r := range text {
		if r < '0' || r > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(text)
	return n, err == nil
}
