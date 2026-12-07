package notify

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"liteshop/internal/netguard"
)

const turnstileVerifyURL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"

// Turnstile 校验 Cloudflare Turnstile 人机验证令牌。
type Turnstile struct {
	client    *http.Client
	verifyURL string
}

// NewTurnstile 创建校验器。
func NewTurnstile() *Turnstile {
	return &Turnstile{client: netguard.NewClient(netguard.PublicOnly, 10*time.Second), verifyURL: turnstileVerifyURL}
}

// Verify 报告 token 是否有效。
//
// 返回 (false, nil) 表示 Cloudflare 明确判定令牌无效；返回错误表示校验服务本身
// 不可用，由调用方决定放行还是拒绝。
func (t *Turnstile) Verify(ctx context.Context, secret, token, remoteIP string) (bool, error) {
	if strings.TrimSpace(token) == "" || len(token) > 2048 {
		return false, nil
	}
	form := url.Values{"secret": {secret}, "response": {token}}
	if remoteIP != "" {
		form.Set("remoteip", remoteIP)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.verifyURL, strings.NewReader(form.Encode()))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := t.client.Do(req)
	if err != nil {
		return false, transient("无法连接人机验证服务")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, transient("人机验证服务暂时不可用")
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody))
	var reply struct {
		Success *bool `json:"success"`
	}
	if err := json.Unmarshal(body, &reply); err != nil || reply.Success == nil {
		return false, transient("人机验证服务回执无效")
	}
	return *reply.Success, nil
}
