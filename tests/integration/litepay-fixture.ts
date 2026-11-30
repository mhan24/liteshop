import { eq } from "drizzle-orm";
import { db } from "@/db";
import { orders, payments } from "@/db/schema";
import { encryptSecret } from "@/lib/secret-box";
import { litepaySign } from "@/lib/litepay-sign";
import { minorToNumber } from "@/lib/money";
import { updateConfig } from "@/server/settings";
import { createOrder } from "@/server/orders";
import { seedAutoProduct } from "../helpers";

/**
 * LitePay 渠道测试夹具：直接建一张 mark 为 litepay 的支付记录，
 * 用真实签名算法构造回调，覆盖真实网关的验签与确认路径
 * （建单走 mock，因为测试环境不访问外网）。
 */
export const LITEPAY_TEST_TOKEN = "litepay-test-token";

async function configureGateway(): Promise<void> {
  await updateConfig({
    litepayEnabled: true,
    litepayApiBase: "https://pay.test.local",
    litepayTokenEnc: encryptSecret(LITEPAY_TEST_TOKEN),
    litepayCurrencies: "USDT,USDC",
    litepayTimeoutSeconds: 600,
    litepayReselect: true,
  });
}

async function prepareLitepayOrder(slug: string, quantity = 1, cardCount = 3) {
  await configureGateway();
  const { skuId } = await seedAutoProduct(slug, cardCount, 100);
  const checkoutKey = crypto.randomUUID();
  const r = await createOrder({ checkoutKey, email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity }] });
  const orderRows = await db.select().from(orders).where(eq(orders.orderNo, r.orderNo));
  const order = orderRows[0]!;
  const providerRef = `LP${Date.now().toString(36)}`;
  await db
    .update(payments)
    .set({ channel: "litepay", gatewayOrigin: "https://pay.test.local", callbackTokenEnc: encryptSecret(LITEPAY_TEST_TOKEN), providerRef, paymentUrl: `https://pay.test.local/pay/${providerRef}`, expectedAmount: null })
    .where(eq(payments.orderId, order.id));
  const payRows = await db.select().from(payments).where(eq(payments.orderId, order.id));
  return { r, order, payment: payRows[0]!, checkoutKey };
}

function signedNotify(input: {
  orderNo: string;
  providerRef: string;
  amountCents: number;
  status: number;
}, signingKey = LITEPAY_TEST_TOKEN): string {
  const body: Record<string, unknown> = {
    trade_id: input.providerRef,
    order_id: input.orderNo,
    amount: minorToNumber(input.amountCents),
    actual_amount: minorToNumber(input.amountCents),
    token: "TReceiverUID",
    block_transaction_id: "1234567890",
    status: input.status,
  };
  return JSON.stringify({ ...body, signature: litepaySign(body, signingKey) });
}

export const lipayTestHelpers = {
  prepareLitepayOrder,
  signedNotify,
  configureGateway,
  token: LITEPAY_TEST_TOKEN,
};
