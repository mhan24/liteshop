import { createHmac } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders, orderItems, payments, products, skus } from "@/db/schema";
import { env } from "@/lib/env";
import { checkoutRequestIdentity } from "@/lib/checkout-request";
import { sha256Hex } from "@/lib/litepay-sign";
import { generateOrderNo } from "@/lib/order-no";
import { hashQueryPassword, queryPasswordFromBytes } from "@/lib/query-password";
import { assignOrderOwner } from "./buyers";
import { reserveStock } from "./inventory";
import { notifyLowStockCrossings } from "./notify";
import { activePaymentUrl } from "./order-query";
import { OrderError } from "./order-state";
import { getActiveGateway } from "./payments";
import { startPaymentAttempt } from "./payments/attempt";
import { getConfig, getSiteUrl } from "./settings";
import { isUniqueViolation, type Tx } from "./db-tx";

export interface CheckoutItemInput {
  skuId: number;
  unitPriceCents: number;
  quantity: number;
  inputValues?: Record<string, string>;
}

export interface CreateOrderInput {
  email: string;
  items: CheckoutItemInput[];
  checkoutKey: string;
  note?: string;
}

export interface CreateOrderResult {
  orderNo: string;
  queryPassword: string;
  totalCents: number;
  status: string;
  paymentUrl: string | null;
  reconciling: boolean;
}

function normalizeItems(items: CheckoutItemInput[]) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 20)
    throw new OrderError("INVALID_INPUT", "购物车须包含 1 至 20 项规格");
  const merged = new Map<number, Required<CheckoutItemInput>>();
  for (const item of items) {
    if (!Number.isSafeInteger(item.skuId) || item.skuId < 1 || !Number.isInteger(item.quantity) ||
        item.quantity < 1 || item.quantity > 99) throw new OrderError("INVALID_INPUT", "请检查规格和数量");
    if (!Number.isSafeInteger(item.unitPriceCents) || item.unitPriceCents < 0)
      throw new OrderError("INVALID_INPUT", "请重新核对商品单价");
    const values = item.inputValues ?? {};
    if (typeof values !== "object" || Array.isArray(values)) throw new OrderError("INVALID_INPUT", "交付资料格式有误");
    const fields = Object.entries(values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    if (fields.length > 10 || fields.some(([k, v]) => !k || k.length > 50 || k === "prototype" || k in Object.prototype ||
        typeof v !== "string" || !v.trim() || v.length > 500)) throw new OrderError("INVALID_INPUT", "交付资料格式有误");
    const inputValues = Object.fromEntries(fields.map(([k, v]) => [k, v.trim()]));
    const prev = merged.get(item.skuId);
    if (prev && prev.unitPriceCents !== item.unitPriceCents)
      throw new OrderError("INVALID_INPUT", "同一规格的单价须一致");
    if (prev && JSON.stringify(inputValues) !== JSON.stringify(prev.inputValues)) {
      throw new OrderError("INVALID_INPUT", "同一规格的交付资料须一致");
    }
    const quantity = item.quantity + (prev?.quantity ?? 0);
    if (quantity > 99) throw new OrderError("INVALID_INPUT", "同一规格限购 99 件");
    merged.set(item.skuId, { skuId: item.skuId, unitPriceCents: item.unitPriceCents, quantity, inputValues });
  }
  return [...merged.values()].sort((a, b) => a.skuId - b.skuId);
}

async function readLines(tx: Tx, items: ReturnType<typeof normalizeItems>) {
  // Lock parents before SKUs and sort each set independently. Multi-product baskets can overlap in any order.
  const ids = items.map((item) => item.skuId);
  const productRows = await tx.select({ id: products.id, name: products.name, status: products.status })
    .from(products).innerJoin(skus, eq(products.id, skus.productId)).where(inArray(skus.id, ids))
    .orderBy(asc(products.id)).for("share", { of: products });
  const skuRows = await tx.select().from(skus).where(inArray(skus.id, ids)).orderBy(asc(skus.id)).for("no key update");
  const byProduct = new Map(productRows.map((product) => [product.id, product]));
  const bySku = new Map(skuRows.map((sku) => [sku.id, sku]));
  return items.map((item) => {
    const sku = bySku.get(item.skuId);
    const product = sku && byProduct.get(sku.productId);
    if (!sku || !product || product.status !== "on" || sku.status !== "on")
      throw new OrderError("PRODUCT_NOT_FOUND", "商品不存在或已下架");
    if (sku.priceCents !== item.unitPriceCents)
      throw new OrderError("PRICE_CHANGED", "商品价格已变动，请核对最新价格后再次提交。");
    if (sku.inputFields.length !== Object.keys(item.inputValues).length ||
        sku.inputFields.some((key) => !Object.hasOwn(item.inputValues, key)))
      throw new OrderError("INVALID_INPUT", "请按所选规格填写完整交付资料");
    return {
      ...item, skuName: sku.name, skuCode: sku.code, productId: product.id, productName: product.name,
      fulfillmentType: sku.fulfillmentType, unitPriceCents: sku.priceCents,
      lineTotalCents: item.quantity * sku.priceCents,
    };
  });
}

export async function createOrder(input: CreateOrderInput, memberId?: number): Promise<CreateOrderResult> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200)
    throw new OrderError("INVALID_INPUT", "请输入有效的下单邮箱");
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.checkoutKey))
    throw new OrderError("INVALID_INPUT", "结算凭据已失效，请刷新后重试");
  const items = normalizeItems(input.items);
  const note = input.note?.trim().slice(0, 500) ?? "";
  const key = input.checkoutKey.toLowerCase();
  const checkoutKeyHash = sha256Hex(key);
  const fingerprint = sha256Hex(checkoutRequestIdentity(memberId ?? null, email, note, items));
  // Neither the request key nor a recoverable guest password is stored. Identical retries can recover a lost receipt.
  const queryPassword = queryPasswordFromBytes(createHmac("sha256", env.AUTH_SECRET)
    .update(`checkout-v3:${key}:${fingerprint}`).digest());
  const [gateway, siteUrl, config, queryPasswordHash] = await Promise.all([
    getActiveGateway(), getSiteUrl(), getConfig(), hashQueryPassword(queryPassword),
  ]);

  const place = () => db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${checkoutKeyHash}, 0))`);
    const [existing] = await tx.select().from(orders).where(eq(orders.checkoutKeyHash, checkoutKeyHash));
    if (existing) {
      if (existing.checkoutFingerprint !== fingerprint) throw new OrderError("CHECKOUT_CONFLICT", "此结算凭据已用于另一笔请求");
      return { order: existing, replay: true, subject: "" };
    }
    if (!gateway) throw new OrderError("NO_PAYMENT_CHANNEL", "收款通道暂不可用，请稍后再试或联系客服");
    const lines = await readLines(tx, items);
    const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
    if (totalCents < 1 || totalCents > 99_999_999) throw new OrderError("INVALID_INPUT", "订单金额超出网关收款范围");
    const [order] = await tx.insert(orders).values({
      orderNo: generateOrderNo(), email, checkoutKeyHash, checkoutFingerprint: fingerprint, queryPasswordHash,
      totalCents, note: note || null,
    }).returning();
    await tx.insert(orderItems).values(lines.map((line) => ({ ...line, orderId: order!.id })));
    if (memberId !== undefined) await assignOrderOwner(tx, order!.id, memberId);
    await reserveStock(tx, order!.id, lines);
    await notifyLowStockCrossings(tx, lines, config.lowStockThreshold);
    return { order: order!, replay: false, subject: lines.map((line) => line.productName).join(" + ") };
  });
  let result: Awaited<ReturnType<typeof place>> | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      result = await place();
      break;
    } catch (err) {
      if (isUniqueViolation(err, "orders_order_no_unique")) continue;
      if (err instanceof Error && err.message === "OUT_OF_STOCK") throw new OrderError("OUT_OF_STOCK", "商品库存不足，请调整数量后再提交");
      throw err;
    }
  }
  if (!result) throw new OrderError("ORDER_NO_COLLISION", "订单号生成失败");
  const { order } = result;
  let status: string = order.status;
  let paymentUrl: string | null = null;
  if (result.replay) {
    const [current] = await db.select().from(payments).where(and(eq(payments.orderId, order.id), eq(payments.isCurrent, true)));
    paymentUrl = await activePaymentUrl(order, current);
  } else {
    const outcome = await startPaymentAttempt({
      gateway, siteUrl, orderId: order.id, orderNo: order.orderNo, amountCents: order.totalCents, subject: result.subject,
    });
    if (outcome.kind === "rejected") {
      throw new OrderError("PAYMENT_FAILED", `创建支付失败：${outcome.message}`);
    } else if (outcome.kind === "inactive") {
      status = outcome.status;
    } else {
      paymentUrl = outcome.payment.paymentUrl;
    }
  }
  return { orderNo: order.orderNo, queryPassword, totalCents: order.totalCents, status, paymentUrl, reconciling: status === "reconciling" };
}
