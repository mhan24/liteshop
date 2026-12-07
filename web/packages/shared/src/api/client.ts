import createClient, { type Middleware } from "openapi-fetch";
import type { components, paths } from "./schema";

/** 接口契约里的全部数据结构（由 api/openapi.json 生成）。 */
export type Schemas = components["schemas"];

/** 服务端稳定的错误码；INTERNAL 是服务端故障，NETWORK 是请求没有到达服务端。 */
export type ApiErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "CONFLICT"
  | "VERSION_CONFLICT"
  | "INVALID_TRANSITION"
  | "RATE_LIMITED"
  | "OUT_OF_STOCK"
  | "PRICE_CHANGED"
  | "FIELDS_CHANGED"
  | "PRODUCT_UNAVAILABLE"
  | "PAYMENT_UNAVAILABLE"
  | "CHECKOUT_CONFLICT"
  | "RECEIPT_UNAVAILABLE"
  | "VERIFICATION_FAILED"
  | "UNAVAILABLE"
  | "INTERNAL"
  | "NETWORK";

/** 所有接口失败都抛出 ApiError；message 是可以直接展示给用户的中文说明。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  /** 字段级错误（字段名 → 说明）。 */
  readonly fields: Record<string, string>;
  /** 错误的附加信息，如 PRICE_CHANGED 的 skuId。 */
  readonly meta: Record<string, string>;
  readonly retryAfterSeconds: number;

  constructor(status: number, problem: Partial<Schemas["Problem"]>) {
    super(problem.message || "请求失败，请稍后再试");
    this.name = "ApiError";
    this.status = status;
    this.code = (problem.code as ApiErrorCode) || "INTERNAL";
    this.fields = problem.fields ?? {};
    this.meta = problem.meta ?? {};
    this.retryAfterSeconds = problem.retryAfterSeconds ?? 0;
  }
}

/** 判断错误是否是指定错误码的 ApiError。 */
export function isApiError(error: unknown, code?: ApiErrorCode): error is ApiError {
  return error instanceof ApiError && (code === undefined || error.code === code);
}

/** 取出可展示的错误说明；非接口错误给出兜底文案。 */
export function errorMessage(error: unknown, fallback = "操作失败，请稍后再试"): string {
  return error instanceof ApiError ? error.message : fallback;
}

async function toApiError(response: Response): Promise<ApiError> {
  try {
    const body: unknown = await response.clone().json();
    if (body && typeof body === "object" && "code" in body) {
      return new ApiError(response.status, body as Schemas["Problem"]);
    }
  } catch {
    // 响应体不是 JSON（如反向代理的错误页），走下面的兜底。
  }
  return new ApiError(response.status, {
    code: "INTERNAL",
    message: response.status === 429 ? "操作过于频繁，请稍后再试" : "服务暂时不可用，请稍后再试",
  });
}

export interface ApiOptions {
  /** 返回当前会话的 CSRF 令牌；未登录时返回空串。 */
  csrfToken?: () => string;
  /** 会话失效（401）时的回调，例如跳转到登录页。 */
  onUnauthenticated?: () => void;
  /** 接口根地址；浏览器里留空即同源。 */
  baseUrl?: string;
  /** 仅测试使用：替换 fetch。 */
  fetch?: typeof fetch;
}

/**
 * 创建类型安全的接口客户端。失败一律抛出 ApiError，
 * 因此成功路径上 `data` 一定有值，可以配合 `unwrap` 使用。
 */
export function createApi(options: ApiOptions = {}) {
  const client = createClient<paths>({ baseUrl: options.baseUrl, credentials: "same-origin", fetch: options.fetch });

  const middleware: Middleware = {
    onRequest({ request }) {
      const token = options.csrfToken?.();
      if (token && request.method !== "GET" && request.method !== "HEAD") {
        request.headers.set("X-CSRF-Token", token);
      }
      return request;
    },
    async onResponse({ response }) {
      if (response.ok) return response;
      const error = await toApiError(response);
      if (error.code === "UNAUTHENTICATED") options.onUnauthenticated?.();
      throw error;
    },
    onError() {
      return new ApiError(0, { code: "NETWORK" as string, message: "网络连接失败，请检查网络后重试" });
    },
  };
  client.use(middleware);
  return client;
}

export type Api = ReturnType<typeof createApi>;

/** 取出成功响应的数据。客户端在失败时已经抛出，所以这里 data 必然存在。 */
export async function unwrap<T>(call: Promise<{ data?: T }>): Promise<T> {
  const { data } = await call;
  if (data === undefined) {
    throw new ApiError(0, { code: "INTERNAL", message: "服务返回了空响应" });
  }
  return data;
}

/** 生成结账幂等键：每次结账意图一个，重试时复用。 */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}
