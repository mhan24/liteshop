package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"liteshop/internal/netguard"
)

const (
	telegramAPI     = "https://api.telegram.org"
	telegramTimeout = 10 * time.Second
	// Telegram 单条消息上限是 4096 字符，留出余量。
	telegramMaxText = 3500
	maxResponseBody = 64 << 10
)

// Telegram 是 Bot API 客户端。
type Telegram struct {
	client  *http.Client
	baseURL string
}

// NewTelegram 创建客户端。Telegram 是固定的公网服务，只允许公网地址。
func NewTelegram() *Telegram {
	return &Telegram{client: netguard.NewClient(netguard.PublicOnly, telegramTimeout), baseURL: telegramAPI}
}

var chatNotFound = regexp.MustCompile(`(?i)^Bad Request: (?:private )?chat not found$`)

// Send 向 chatID 发送一条文本消息。失败时返回 *Failure，错误信息中不含 Bot Token。
func (t *Telegram) Send(ctx context.Context, token, chatID, text string) error {
	if token == "" || chatID == "" {
		return misconfigured("请先启用并填写 Bot Token 与 Chat ID")
	}
	payload, _ := json.Marshal(map[string]any{
		"chat_id":                  chatID,
		"text":                     diagnostic(text, telegramMaxText),
		"disable_web_page_preview": true,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.baseURL+"/bot"+token+"/sendMessage", bytes.NewReader(payload))
	if err != nil {
		return misconfigured("Bot Token 格式无效")
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := t.client.Do(req)
	if err != nil {
		if errors.Is(err, netguard.ErrBlockedAddress) {
			return misconfigured("Telegram 接口地址不允许访问")
		}
		// 网络错误里带着完整请求地址（含 token），不能原样暴露。
		return transient("无法连接 Telegram，稍后自动重试")
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody))

	var reply struct {
		OK          *bool  `json:"ok"`
		ErrorCode   int    `json:"error_code"`
		Description string `json:"description"`
		Parameters  struct {
			RetryAfter      int   `json:"retry_after"`
			MigrateToChatID int64 `json:"migrate_to_chat_id"`
		} `json:"parameters"`
	}
	parsed := json.Unmarshal(body, &reply) == nil

	if resp.StatusCode == http.StatusTooManyRequests || reply.ErrorCode == http.StatusTooManyRequests {
		wait := time.Duration(reply.Parameters.RetryAfter) * time.Second
		if wait <= 0 {
			if secs, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && secs > 0 {
				wait = time.Duration(secs) * time.Second
			}
		}
		if wait <= 0 || wait > time.Hour {
			wait = time.Minute
		}
		return &Failure{Kind: Transient, RetryAfter: wait, Message: fmt.Sprintf("Telegram 限流，请在 %d 秒后重试", int(wait.Seconds()))}
	}
	if resp.StatusCode >= 200 && resp.StatusCode <= 299 {
		if parsed && reply.OK != nil && *reply.OK {
			return nil
		}
		if !parsed || reply.OK == nil {
			return transient("Telegram 回执无效")
		}
	}

	code := resp.StatusCode
	if code >= 200 && code <= 299 {
		code = reply.ErrorCode
	}
	detail := diagnostic(redact(reply.Description, token), 300)
	message := fmt.Sprintf("Telegram 返回 %d %s", code, detail)
	switch {
	case code >= 500:
		return transient(message)
	case code == 400 && reply.Parameters.MigrateToChatID != 0:
		return misconfigured(fmt.Sprintf("Telegram 群组已迁移，请将 Chat ID 更新为 %d", reply.Parameters.MigrateToChatID))
	case code == 401 || code == 403 || code == 404 || (code == 400 && chatNotFound.MatchString(reply.Description)):
		return misconfigured(message)
	}
	return permanent(message)
}
