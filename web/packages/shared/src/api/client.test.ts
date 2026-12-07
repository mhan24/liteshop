// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ApiError, createApi, isApiError, unwrap } from "./client";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function apiWith(handler: (request: Request) => Response | Promise<Response>, options = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)));
  const api = createApi({ baseUrl: "http://shop.test", fetch: fetchMock as unknown as typeof fetch, ...options });
  return { api, fetchMock };
}

describe("createApi", () => {
  it("成功时返回类型化的数据", async () => {
    const { api } = apiWith(() => jsonResponse(200, { siteName: "小店", paymentReady: true, emailReady: false, mockPayment: false }));
    const site = await unwrap(api.GET("/api/shop/site"));
    expect(site.siteName).toBe("小店");
  });

  it("把服务端的 Problem 转成 ApiError 抛出", async () => {
    const { api } = apiWith(() =>
      jsonResponse(409, { code: "PRICE_CHANGED", message: "价格已变动", meta: { skuId: "7" } }),
    );
    const error = await api
      .POST("/api/shop/checkout", {
        params: { header: { "Idempotency-Key": "k" } },
        body: { email: "a@example.com", items: [] },
      })
      .catch((e: unknown) => e);
    expect(isApiError(error, "PRICE_CHANGED")).toBe(true);
    expect((error as ApiError).meta.skuId).toBe("7");
    expect((error as ApiError).message).toBe("价格已变动");
    expect((error as ApiError).status).toBe(409);
  });

  it("字段级错误与限流信息可读取", async () => {
    const { api } = apiWith(() =>
      jsonResponse(429, { code: "RATE_LIMITED", message: "太频繁", retryAfterSeconds: 42, fields: { email: "无效" } }),
    );
    const error = (await api.GET("/api/shop/site").catch((e: unknown) => e)) as ApiError;
    expect(error.retryAfterSeconds).toBe(42);
    expect(error.fields.email).toBe("无效");
  });

  it("非 JSON 的错误页给出兜底文案而不是解析异常", async () => {
    const { api } = apiWith(() => new Response("<html>502</html>", { status: 502 }));
    const error = (await api.GET("/api/shop/site").catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("INTERNAL");
    expect(error.message).not.toContain("html");
  });

  it("网络故障转成 NETWORK 错误", async () => {
    const { api } = apiWith(() => {
      throw new TypeError("fetch failed");
    });
    const error = (await api.GET("/api/shop/site").catch((e: unknown) => e)) as ApiError;
    expect(isApiError(error, "NETWORK")).toBe(true);
  });

  it("只在写操作上附带 CSRF 令牌", async () => {
    const seen: Array<[string, string | null]> = [];
    const { api } = apiWith(
      (request) => {
        seen.push([request.method, request.headers.get("X-CSRF-Token")]);
        return jsonResponse(200, { ok: true });
      },
      { csrfToken: () => "token-1" },
    );
    await api.GET("/api/admin/session");
    await api.POST("/api/admin/logout");
    expect(seen).toEqual([
      ["GET", null],
      ["POST", "token-1"],
    ]);
  });

  it("会话失效时通知调用方", async () => {
    const onUnauthenticated = vi.fn();
    const { api } = apiWith(() => jsonResponse(401, { code: "UNAUTHENTICATED", message: "请先登录" }), { onUnauthenticated });
    await api.GET("/api/admin/dashboard").catch(() => undefined);
    expect(onUnauthenticated).toHaveBeenCalledOnce();
  });
});
