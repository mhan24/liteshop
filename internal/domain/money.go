// Package domain 放纯值对象：金额、订单状态机与结构化错误码。
// 这里的代码不依赖数据库、HTTP 或任何框架。
package domain

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
)

// Currency 是全站唯一的计价币种：商品以美分定价，LitePay 也只受理 USD。
const Currency = "USD"

// Cents 是以「分」为单位的金额。金额运算一律用整数，禁止浮点参与。
type Cents int64

// 单笔金额的可结算范围，与 skus.price_cents 的 CHECK 以及 LitePay 的受理范围一致。
const (
	MinAmount Cents = 1
	MaxAmount Cents = 99_999_999
)

// ErrInvalidAmount 表示金额文本无法无损地表示为整数分。
var ErrInvalidAmount = errors.New("金额无效")

var decimalAmount = regexp.MustCompile(`^(\d{1,12})(?:\.(\d{1,6}))?$`)

// ParseCents 把 "12.34"、"12.5"、"12" 解析为分。
//
// 网关回调最多带 6 位小数；低于一分的非零尾数无法结算，出现即判为无效，
// 绝不四舍五入。不接受符号、指数和千分位。
func ParseCents(text string) (Cents, error) {
	m := decimalAmount.FindStringSubmatch(text)
	if m == nil {
		return 0, ErrInvalidAmount
	}
	frac := m[2]
	if len(frac) > 2 && strings.Trim(frac[2:], "0") != "" {
		return 0, ErrInvalidAmount
	}
	if len(frac) > 2 {
		frac = frac[:2]
	}
	frac += strings.Repeat("0", 2-len(frac))
	n, err := strconv.ParseInt(m[1]+frac, 10, 64)
	if err != nil {
		return 0, ErrInvalidAmount
	}
	return Cents(n), nil
}

// String 返回固定两位小数的写法，如 "12.30"。
func (c Cents) String() string {
	sign := ""
	n := int64(c)
	if n < 0 {
		sign, n = "-", -n
	}
	return sign + strconv.FormatInt(n/100, 10) + "." + pad2(n%100)
}

// Decimal 返回最短的十进制写法（"12.3"、"12"），用作发给网关的 JSON number。
func (c Cents) Decimal() string {
	s := c.String()
	s = strings.TrimRight(s, "0")
	return strings.TrimSuffix(s, ".")
}

// Settleable 报告金额是否在可结算范围内。
func (c Cents) Settleable() bool { return c >= MinAmount && c <= MaxAmount }

func pad2(n int64) string {
	if n < 10 {
		return "0" + strconv.FormatInt(n, 10)
	}
	return strconv.FormatInt(n, 10)
}
