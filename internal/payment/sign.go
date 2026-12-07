package payment

import (
	"bytes"
	"crypto/md5"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"
)

// LitePay 接口签名（BEpusdt 通用签名，与网关 internal/sign 逐字对齐）：
//
//  1. 剔除 signature、空值（null、""）、数组与对象；
//  2. 键按 ASCII 升序；
//  3. 以 k=v 用 & 拼接：布尔值写作 true/false，数值取 JSON 中的原文；
//  4. 末尾直接拼接接口令牌（无分隔符）；
//  5. 取 MD5 的小写十六进制。
//
// 数值必须保持 JSON 里的原始写法：网关按 json.Number 原文重算签名，
// 经过浮点往返的任何改写都会导致验签失败。因此解码一律使用 UseNumber。
func signString(params map[string]any, token string) string {
	keys := make([]string, 0, len(params))
	for k := range params {
		if k != "signature" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)

	var b strings.Builder
	first := true
	for _, k := range keys {
		var text string
		switch v := params[k].(type) {
		case string:
			text = v
		case json.Number:
			text = v.String()
		case bool:
			if v {
				text = "true"
			} else {
				text = "false"
			}
		default: // nil、数组、对象不参与签名
			continue
		}
		if text == "" {
			continue
		}
		if !first {
			b.WriteByte('&')
		}
		first = false
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(text)
	}
	b.WriteString(token)
	return b.String()
}

// Sign 计算参数的 LitePay 签名。数值参数须以 json.Number 传入。
func Sign(params map[string]any, token string) string {
	sum := md5.Sum([]byte(signString(params, token)))
	return hex.EncodeToString(sum[:])
}

// equalHex 以恒定时间比较两个十六进制摘要（不区分大小写）。
func equalHex(a, b string) bool {
	if a == "" || len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(strings.ToLower(a)), []byte(strings.ToLower(b))) == 1
}

// decodeObject 把报文解析为 JSON 对象并保留数值原文；拒绝数组、标量与尾随内容。
func decodeObject(body []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, errors.New("报文不是有效的 JSON")
	}
	if dec.More() {
		return nil, errors.New("报文含多余内容")
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("报文必须是 JSON 对象")
	}
	return obj, nil
}

// signedBody 序列化带签名的请求体。
func signedBody(params map[string]any, token string) ([]byte, error) {
	out := make(map[string]any, len(params)+1)
	for k, v := range params {
		out[k] = v
	}
	out["signature"] = Sign(params, token)
	return json.Marshal(out)
}
