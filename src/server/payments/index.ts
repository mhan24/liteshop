import { env } from "@/lib/env";
import type { GatewayRuntime, GatewayType, PaymentAdapter } from "./types";
import { getLitepayConfig, isLitepayReady, litepayAdapter, toGatewayRuntime } from "./litepay";
import { MOCK_TOKEN, mockAdapter } from "./mock";

/**
 * 单一支付网关：LitePay 收银台。
 *
 * 站点不再维护多渠道表：网关地址、接口令牌、有效期与币种限制都在后台
 * 「设置 · 支付网关」里，回调固定走 /api/webhooks/litepay。
 * PAYMENT_DRIVER=mock 时改用进程内模拟网关（开发与自动化测试）。
 */

export const MOCK_GATEWAY: GatewayRuntime = {
  type: "mock",
  apiBase: null,
  token: MOCK_TOKEN,
  currencies: null,
  timeoutSeconds: 1800,
  reselect: false,
};

export interface ActiveGateway {
  type: GatewayType;
  runtime: GatewayRuntime;
}

/** 当前生效的网关；未配置（或已停用）时返回 null，下单会被拒绝 */
export async function getActiveGateway(): Promise<ActiveGateway | null> {
  if (env.PAYMENT_DRIVER === "mock") {
    return { type: "mock", runtime: MOCK_GATEWAY };
  }
  const cfg = await getLitepayConfig();
  if (!isLitepayReady(cfg)) return null;
  return { type: "litepay", runtime: toGatewayRuntime(cfg) };
}

/** 撤销只能发往建单的网关；同一网关轮换令牌后使用当前凭据。 */
export async function getCancellationGateway(type: GatewayType, origin: string | null): Promise<GatewayRuntime | null> {
  if (type === "mock") return MOCK_GATEWAY;
  const cfg = await getLitepayConfig();
  return origin && origin === cfg.apiBase ? toGatewayRuntime(cfg) : null;
}

export function getAdapter(type: GatewayType): PaymentAdapter {
  return type === "mock" ? mockAdapter : litepayAdapter;
}

/** 回调地址（站点对外地址之后的部分） */
export function webhookPath(type: GatewayType): string {
  return type === "mock" ? "/api/webhooks/mock" : "/api/webhooks/litepay";
}

/** 收款就绪状态取决于当前驱动，后台编辑的始终是已保存的 LitePay 配置。 */
export async function getGatewayStatus() {
  const cfg = await getLitepayConfig();
  return {
    ready: env.PAYMENT_DRIVER === "mock" || isLitepayReady(cfg),
    driver: env.PAYMENT_DRIVER,
    enabled: cfg.enabled,
    hasToken: cfg.hasToken,
    timeoutSeconds: cfg.timeoutSeconds,
    reselect: cfg.reselect,
  };
}
