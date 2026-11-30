import { normalizeHttpUrl } from "@/lib/http-url";
import { litepaySign, parseLitepayJson, safeEqualHex } from "@/lib/litepay-sign";
import { minorToNumber, SITE_CURRENCY, toMinorUnits } from "@/lib/money";
import { isPostgresText } from "@/lib/postgres-text";
import { revealSecret } from "@/lib/secret-box";
import { readConfig } from "@/server/settings";
import type {
  CreateOutcome,
  CreatePaymentInput,
  GatewayRuntime,
  NotifyVerification,
  PaymentAdapter,
} from "./types";

/**
 * LitePay 收银台适配器（BEpusdt 兼容 JSON 接口，mhan24/litepay）。
 *
 * 契约要点（按网关源码 internal/server/bepusdt.go 对齐）：
 * - 下单 POST {api_base}/api/v1/order/create-order，MD5 签名（见 lib/litepay-sign）
 * - 请求字段：order_id / notify_url / redirect_url / amount（JSON number）/ name /
 *   fiat（只接受 USD）/ timeout（0 或 120–86400 秒）/ reselect / currencies（可选）
 * - 业务失败也可能是 HTTP 200，通过 status_code 区分明确拒绝与待核实结果。
 * - 响应 data：trade_id / payment_url / expiration_time（剩余秒）/ amount（法币）
 * - 回调 POST JSON：trade_id / order_id / amount / actual_amount / token /
 *   block_transaction_id / status / signature，只会有 status=2（成功）
 * - 商户应答：HTTP 2xx + 正文 success（网关判定交付完成）
 * - 关单 POST {api_base}/api/v1/order/cancel-transaction {trade_id, signature}
 *
 * 金额限制：网关只受理 [0.0001, 1000000) USD，且回调验签要求金额保持十进制形态；
 * 本站按美分结算，因此可用区间是 0.01–999999.99 USD，超出直接拒绝建单。
 */

export const MIN_TIMEOUT_SECONDS = 120;
export const MAX_TIMEOUT_SECONDS = 86_400;
export const DEFAULT_TIMEOUT_SECONDS = 600;
export const MIN_AMOUNT_CENTS = 1;
export const MAX_AMOUNT_CENTS = 99_999_999;

const CREATE_PATH = "/api/v1/order/create-order";
const CANCEL_PATH = "/api/v1/order/cancel-transaction";
const REQUEST_TIMEOUT_MS = 15_000;

export interface LitepayConfig {
  /** 是否启用网关（关闭时前台不接受下单） */
  enabled: boolean;
  /** 网关地址（origin；非法或未填写为 null） */
  apiBase: string | null;
  /** 是否已保存接口令牌（后台表单用，不回显明文） */
  hasToken: boolean;
  /** 解密后的令牌（服务端内部使用） */
  token: string | null;
  timeoutSeconds: number;
  /** 收银台币种限制，如 "USDT,USDC" */
  currencies: string | null;
  reselect: boolean;
}

export function normalizeTimeout(raw: number | string | null | undefined): number {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (n == null || !Number.isFinite(n)) return DEFAULT_TIMEOUT_SECONDS;
  const sec = Math.trunc(n);
  if (sec === 0) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(Math.max(sec, MIN_TIMEOUT_SECONDS), MAX_TIMEOUT_SECONDS);
}

/** 同一编号必须能从回调查到、写入 PostgreSQL 并编码到收银台路径。 */
export function litepayReference(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 128 || !isPostgresText(value)) return null;
  return value.trim() || null;
}

/** 网关对外的收银台域名可以与内部 API 不同，但路径必须指向同一笔交易。 */
export function litepayCashierUrl(raw: string | null, tradeId: string | null, apiBase?: string | null): string | null {
  const safe = normalizeHttpUrl(raw);
  const ref = litepayReference(tradeId);
  if (!safe || !ref || ref !== tradeId) return null;
  const cashier = new URL(safe);
  if (cashier.pathname !== `/pay/${encodeURIComponent(tradeId)}` || cashier.search || cashier.hash) return null;
  if (cashier.protocol === "http:" && !apiBase?.toLowerCase().startsWith("http://")) return null;
  return cashier.href;
}

/** 读取网关配置（令牌解密后仅存在于服务端内存） */
export async function getLitepayConfig(): Promise<LitepayConfig> {
  // Worker 与保存配置的 Web 进程各自缓存设置，撤销交易时需使用最新的地址和令牌。
  const c = await readConfig();
  // AUTH_SECRET 变更后旧密文解不开：视为未配置，等后台重新录入令牌
  const rawToken = revealSecret(c.litepayTokenEnc);
  const token = rawToken?.trim() ? rawToken : null;
  return {
    enabled: c.litepayEnabled,
    apiBase: c.litepayApiBase || null,
    hasToken: token !== null,
    token,
    timeoutSeconds: normalizeTimeout(c.litepayTimeoutSeconds),
    currencies: c.litepayCurrencies || null,
    reselect: c.litepayReselect,
  };
}

export function toGatewayRuntime(cfg: LitepayConfig): GatewayRuntime {
  return {
    type: "litepay",
    apiBase: cfg.apiBase,
    token: cfg.token,
    currencies: cfg.currencies,
    timeoutSeconds: cfg.timeoutSeconds,
    reselect: cfg.reselect,
  };
}

export function validLitepayCurrencies(value: string | null): boolean {
  return Buffer.byteLength(value ?? "", "utf8") <= 64;
}

/** 按网关的字节限制检查已保存的配置，避免锁库存后才发现建单参数无效。 */
export function isLitepayReady(cfg: LitepayConfig): boolean {
  return cfg.enabled && cfg.apiBase !== null && cfg.token !== null && validLitepayCurrencies(cfg.currencies);
}

interface CreateOrderResponse {
  status_code?: number;
  message?: string;
  data?: {
    trade_id?: string;
    order_id?: string;
    status?: number;
    payment_url?: string;
    expiration_time?: number;
    amount?: string | number;
  };
}

// LitePay 也会用业务 400 报告已建单后的通道故障。只有建单前的请求校验错误可以释放库存。
const invalidCreateRequest = new Set([
  "signature verification failed", "request body too large", "request error", "request field exceeds maximum length",
  "amount must be a JSON number", "amount must be a positive exact decimal with at most six significant fractional digits",
  "amount outside the upstream mall interoperable range [0.0001, 1000000)",
  "order_id, notify_url, redirect_url and amount are required", "redirect_url must be an absolute http(s) URL",
  "notify_url 必须是有效的商户回调地址", "生产回调必须使用 HTTPS 标准端口", "商户回调主机未列入 server.notify_hosts",
  "timeout must be 0 or between 120 and 86400 seconds",
]);

export const litepayAdapter: PaymentAdapter = {
  async createPayment(gateway, input: CreatePaymentInput): Promise<CreateOutcome> {
    if (!gateway.apiBase || !gateway.token?.trim()) {
      return { kind: "rejected", message: "LitePay 网关地址或接口令牌未配置" };
    }
    if (input.amountCents < MIN_AMOUNT_CENTS || input.amountCents > MAX_AMOUNT_CENTS) {
      return {
        kind: "rejected",
        message: "订单金额超出 LitePay 受理范围（0.01–999999.99 USD）",
      };
    }
    const body: Record<string, unknown> = {
      order_id: input.orderNo,
      notify_url: input.notifyUrl,
      redirect_url: input.redirectUrl,
      amount: minorToNumber(input.amountCents),
      fiat: SITE_CURRENCY,
      // LitePay limits name to 255 UTF-8 bytes; the itemized receipt stays in the shop.
      name: Buffer.byteLength(input.subject, "utf8") <= 255 ? input.subject : input.orderNo,
      timeout: normalizeTimeout(gateway.timeoutSeconds),
      reselect: gateway.reselect,
      ...(gateway.currencies ? { currencies: gateway.currencies } : {}),
    };
    const signed = { ...body, signature: litepaySign(body, gateway.token) };

    let res: Response;
    try {
      res = await fetch(`${gateway.apiBase}${CREATE_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(signed),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (err) {
      return {
        kind: "unknown",
        message: `创建订单请求失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        kind: "unknown",
        message: `创建订单失败（HTTP ${res.status}）`,
      };
    }

    let json: unknown;
    try {
      json = parseLitepayJson(await res.text());
    } catch {
      return { kind: "unknown", message: "创建订单响应无法解析（网关可能已建单）" };
    }
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      return { kind: "unknown", message: "创建订单响应结构异常" };
    }
    const parsed = json as CreateOrderResponse;
    if (typeof parsed.status_code === "number" && parsed.status_code >= 400) {
      const message = typeof parsed.message === "string" ? parsed.message.trim() : "";
      const invalid = parsed.status_code === 400 && (invalidCreateRequest.has(message) ||
        message.startsWith("request error: ") || message.startsWith("request json error: ") || message.startsWith("unsupported fiat: "));
      if (invalid) return { kind: "rejected", message };
      return { kind: "unknown", message: `网关未确认建单结果（业务 ${parsed.status_code}）` };
    }
    if (parsed.status_code !== 200) return { kind: "unknown", message: "网关未确认建单结果" };
    const data = parsed.data;
    if (data?.order_id !== input.orderNo || data.amount == null || toMinorUnitsOrNull(data.amount) !== input.amountCents) {
      return { kind: "unknown", message: "网关返回的商户订单号或金额不符，订单保留待核实" };
    }
    const tradeId = litepayReference(data.trade_id);
    if (!tradeId) return { kind: "unknown", message: "网关交易号无效，订单保留待核实" };
    if (data.status === 3 || data.status === 4) {
      return { kind: "closed", providerRef: tradeId, message: data.status === 3 ? "网关订单已过期" : "网关订单已取消" };
    }
    if (data.status !== 1) {
      return { kind: "unknown", message: "网关交易已结束付款，订单保留待核实" };
    }
    const rawUrl = typeof data.payment_url === "string" ? data.payment_url.trim() : "";
    const paymentUrl = litepayCashierUrl(rawUrl, tradeId, gateway.apiBase);
    if (!paymentUrl) {
      return { kind: "unknown", message: "收银台地址与网关交易不符，订单保留待核实" };
    }
    // expiration_time 是「剩余秒数」而非 Unix 时间戳
    const seconds = data.expiration_time;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_SECONDS) {
      return { kind: "unknown", message: "网关交易已到期或有效期异常，订单保留待核实" };
    }
    return {
      kind: "created",
      payment: {
        providerRef: tradeId,
        paymentUrl,
        // 建单响应只有法币金额；加密货币实付数量由回调 actual_amount 给出，
        // 两者口径不同，不能互相核对。
        expectedAmount: null,
        expiresAt: new Date(Date.now() + seconds * 1000),
        raw: data,
      },
    };
  },

  verifyNotify(token, body): NotifyVerification {
    if (!token.trim()) return { ok: false, error: "缺少交易验签密钥" };
    if (Object.values(body).some((v) => typeof v === "number" && !Number.isFinite(v))) {
      return { ok: false, error: "回调报文含无效数值" };
    }
    const given = body["signature"];
    if (typeof given !== "string" || given === "") return { ok: false, error: "缺少签名" };
    if (!safeEqualHex(litepaySign(body, token), given.trim())) {
      return { ok: false, error: "签名校验失败" };
    }
    const statusValue = body["status"];
    const status = typeof statusValue === "number" || (typeof statusValue === "string" && /^\d+$/.test(statusValue))
      ? Number(statusValue) : NaN;
    if (!Number.isSafeInteger(status)) return { ok: false, error: "回调状态非法" };
    const orderNo = litepayReference(body["order_id"]);
    if (!orderNo) return { ok: false, error: "order_id 无效" };
    const providerRef = litepayReference(body["trade_id"]);
    if (!providerRef) return { ok: false, error: "trade_id 无效" };
    const amount = body["amount"] ?? null;
    const actual = body["actual_amount"] ?? null;
    if ((amount !== null && toMinorUnitsOrNull(amount) === null) ||
        (status === 2 && amount === null)) {
      return { ok: false, error: "回调金额非法" };
    }
    if ((actual !== null && ((typeof actual !== "string" && typeof actual !== "number") || !/^\d+(?:\.\d{1,6})?$/.test(String(actual)) || !Number.isFinite(Number(actual)) || Number(actual) <= 0)) ||
        (status === 2 && actual === null)) {
      return { ok: false, error: "回调实付金额非法" };
    }
    return {
      ok: true,
      payload: {
        providerRef,
        orderNo,
        amount: amount as string | number | null,
        actualAmount: actual === null ? null : String(actual),
        status,
      },
    };
  },

  async cancelPayment(gateway, providerRef, orderNo) {
    if (!gateway.apiBase || !gateway.token?.trim()) return { ok: false, message: "网关未配置，跳过撤销" };
    if (!providerRef && !orderNo) return { ok: false, message: "缺少关单交易号" };
    const body: Record<string, string> = {};
    if (orderNo) body.order_id = orderNo;
    if (providerRef) body.trade_id = providerRef;
    try {
      const res = await fetch(`${gateway.apiBase}${CANCEL_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, signature: litepaySign(body, gateway.token) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, message: `网关未受理撤销（HTTP ${res.status}）` };
      }
      const json = (await res.json().catch(() => null)) as {
        status_code?: number; message?: string; data?: { order_id?: string; trade_id?: string };
      } | null;
      if (json?.status_code === 200 && json.message === "success") {
        const trade = litepayReference(json.data?.trade_id);
        const order = litepayReference(json.data?.order_id);
        if (!trade || !order ||
            (providerRef && json.data?.trade_id !== providerRef) || (orderNo && json.data?.order_id !== orderNo)) {
          return { ok: false, message: "网关撤销回执与本单不符" };
        }
        return { ok: true, providerRef: trade, message: "网关已受理撤销" };
      }
      if (json?.status_code === 400 &&
          (json.message === "已支付订单不能关闭" || json.message === "已支付订单缺少唯一到账证据，需人工核对")) {
        return { ok: false, needsReview: true, message: json.message };
      }
      return { ok: false, message: `网关未受理撤销：HTTP ${res.status} ${json?.message ?? ""}`.trim() };
    } catch (err) {
      return {
        ok: false,
        message: `撤销请求失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
};

/** 金额可解析为美分则返回数值，否则 null（用于回调报文端口级校验） */
function toMinorUnitsOrNull(v: unknown): number | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  try {
    return toMinorUnits(v);
  } catch {
    return null;
  }
}
