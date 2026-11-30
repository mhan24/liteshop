import { createHmac } from "node:crypto";
import { and, asc, eq, exists, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { orderOwners } from "@/db/identity";
import { orders, orderItems, payments, products, skus } from "@/db/schema";
import { env } from "@/lib/env";
import { checkoutKeyPattern, checkoutRequestIdentity } from "@/lib/checkout-request";
import { sha256Hex } from "@/lib/litepay-sign";
import { generateOrderNo } from "@/lib/order-no";
import { isPostgresText } from "@/lib/postgres-text";
import { hashQueryPassword, queryPasswordFromBytes, verifyQueryPassword } from "@/lib/query-password";
import { assertBuyerSession } from "./buyers";
import { reserveStock } from "./inventory";
import { notifyLowStockCrossings } from "./notify";
import { activePaymentUrl, paymentLinkFields } from "./order-query";
import { OrderError } from "./order-state";
import { getActiveGateway } from "./payments";
import { startPaymentAttempt } from "./payments/attempt";
import { getConfig, getSiteUrl } from "./settings";
import { isUniqueViolation, type Tx } from "./db-tx";

export interface CheckoutItemInput {
  skuId: number;
  cartLineId?: string;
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
}

export class ReceiptUnavailable extends OrderError {
  constructor(readonly orderNo: string) {
    super("RECEIPT_UNAVAILABLE", "订单已创建，原查单密码无法恢复。请先保存订单号并联系客服核对。");
  }
}

function receiptPassword(key: string, fingerprint: string) {
  return queryPasswordFromBytes(createHmac("sha256", env.AUTH_SECRET)
    .update(`checkout-v3:${key}:${fingerprint}`).digest());
}

function assertCheckoutOwner(ownerId: number | null, memberId: number | undefined) {
  if (ownerId !== (memberId ?? null))
    throw new OrderError("CHECKOUT_OWNER_CHANGED", "这笔订单的归属与当前登录状态不符，请核对所属账户或使用已保存的凭据查单。");
}

// Gateway calls and password verification can outlive a claim or a payment. Read the receipt after both.
async function readCheckoutReceipt(orderId: string, queryPassword: string | null, memberId?: number): Promise<CreateOrderResult> {
  const [row] = await db.select({
    orderNo: orders.orderNo, status: orders.status, totalCents: orders.totalCents, expiresAt: orders.expiresAt,
    ownerId: orderOwners.buyerId, payment: paymentLinkFields,
  }).from(orders).leftJoin(orderOwners, eq(orderOwners.orderId, orders.id))
    .leftJoin(payments, and(eq(payments.orderId, orders.id), eq(payments.isCurrent, true),
      exists(db.select({ id: orderItems.id }).from(orderItems).where(eq(orderItems.orderId, orders.id)))))
    .where(eq(orders.id, orderId));
  if (!row) throw new OrderError("ORDER_NOT_FOUND", "订单不存在，请重新核对。");
  assertCheckoutOwner(row.ownerId, memberId);
  if (memberId !== undefined) await assertBuyerSession(memberId);
  if (!queryPassword) throw new ReceiptUnavailable(row.orderNo);
  return {
    orderNo: row.orderNo, status: row.status, totalCents: row.totalCents, queryPassword,
    paymentUrl: activePaymentUrl(row, row.payment),
  };
}

async function recoverReceipt(key: string, order: Pick<typeof orders.$inferSelect,
  "id" | "checkoutFingerprint" | "queryPasswordHash">, memberId?: number) {
  const password = receiptPassword(key, order.checkoutFingerprint);
  const valid = await verifyQueryPassword(order.queryPasswordHash, password);
  return readCheckoutReceipt(order.id, valid ? password : null, memberId);
}

export async function recoverCheckout(key: string, email: string, memberId?: number) {
  key = key.toLowerCase();
  const [order] = await db.select({
    id: orders.id, checkoutFingerprint: orders.checkoutFingerprint, queryPasswordHash: orders.queryPasswordHash,
  }).from(orders).where(and(eq(orders.checkoutKeyHash, sha256Hex(key)), eq(orders.email, email.trim().toLowerCase())));
  return order ? recoverReceipt(key, order, memberId) : null;
}

function normalizeItems(items: CheckoutItemInput[]) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 20)
    throw new OrderError("INVALID_INPUT", "购物车须包含 1 至 20 项规格");
  const merged = new Map<number, CheckoutItemInput & { inputValues: Record<string, string> }>();
  for (const item of items) {
    if (!Number.isInteger(item.skuId) || item.skuId < 1 || item.skuId > 2_147_483_647 || !Number.isInteger(item.quantity) ||
        item.quantity < 1 || item.quantity > 99) throw new OrderError("INVALID_INPUT", "请检查规格和数量");
    if (!Number.isSafeInteger(item.unitPriceCents) || item.unitPriceCents < 0)
      throw new OrderError("INVALID_INPUT", "请重新核对商品单价");
    const values = item.inputValues ?? {};
    if (typeof values !== "object" || Array.isArray(values)) throw new OrderError("INVALID_INPUT", "交付资料格式有误");
    const fields = Object.entries(values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    if (fields.length > 10 || fields.some(([k, v]) => !k || k.length > 50 || !isPostgresText(k) || k === "prototype" || k in Object.prototype ||
        typeof v !== "string" || !v.trim() || v.length > 500 || !isPostgresText(v))) throw new OrderError("INVALID_INPUT", "交付资料格式有误");
    const inputValues = Object.fromEntries(fields.map(([k, v]) => [k, v.trim()]));
    const prev = merged.get(item.skuId);
    if ((item.cartLineId !== undefined && !/^[0-9a-f]{32}$/.test(item.cartLineId)) || (prev && prev.cartLineId !== item.cartLineId))
      throw new OrderError("INVALID_INPUT", "购物车条目已变动，请重新核对。");
    if (prev && prev.unitPriceCents !== item.unitPriceCents)
      throw new OrderError("INVALID_INPUT", "同一规格的单价须一致");
    if (prev && JSON.stringify(inputValues) !== JSON.stringify(prev.inputValues)) {
      throw new OrderError("INVALID_INPUT", "同一规格的交付资料须一致");
    }
    const quantity = item.quantity + (prev?.quantity ?? 0);
    if (quantity > 99) throw new OrderError("INVALID_INPUT", "同一规格限购 99 件");
    merged.set(item.skuId, { skuId: item.skuId, cartLineId: item.cartLineId, unitPriceCents: item.unitPriceCents, quantity, inputValues });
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
      throw new OrderError("FIELDS_CHANGED", "请核对该规格当前所需的交付资料，补全后再次提交。");
    return {
      skuId: sku.id, quantity: item.quantity, inputValues: item.inputValues,
      skuName: sku.name, skuCode: sku.code, productId: product.id, productName: product.name,
      fulfillmentType: sku.fulfillmentType, unitPriceCents: sku.priceCents,
      lineTotalCents: item.quantity * sku.priceCents,
    };
  });
}

export async function createOrder(input: CreateOrderInput, memberId?: number): Promise<CreateOrderResult> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200 || !isPostgresText(email))
    throw new OrderError("INVALID_INPUT", "请输入有效的下单邮箱");
  if (!checkoutKeyPattern.test(input.checkoutKey))
    throw new OrderError("INVALID_INPUT", "结算凭据已失效，请刷新后重试");
  const items = normalizeItems(input.items);
  const note = input.note?.trim().slice(0, 500) ?? "";
  if (!isPostgresText(note)) throw new OrderError("INVALID_INPUT", "备注含有无法保存的字符，请修改后重新提交。");
  const key = input.checkoutKey.toLowerCase();
  const checkoutKeyHash = sha256Hex(key);
  const fingerprintFor = (buyerId: number | null) => sha256Hex(checkoutRequestIdentity(buyerId, email, note, items));
  const fingerprint = fingerprintFor(memberId ?? null);
  async function existingOrder(reader: Tx | typeof db) {
    const [order] = await reader.select({ id: orders.id, email: orders.email, checkoutFingerprint: orders.checkoutFingerprint,
      queryPasswordHash: orders.queryPasswordHash, ownerId: orderOwners.buyerId }).from(orders)
      .leftJoin(orderOwners, eq(orderOwners.orderId, orders.id))
      .where(eq(orders.checkoutKeyHash, checkoutKeyHash));
    if (!order) return;
    if (order.email === email) {
      assertCheckoutOwner(order.ownerId, memberId);
      // A member can claim an order after the original guest request was fingerprinted.
      if (order.checkoutFingerprint === fingerprint || (memberId !== undefined && order.checkoutFingerprint === fingerprintFor(null)))
        return order;
    }
    throw new OrderError("CHECKOUT_CONFLICT", "上次提交的订单已存在，请先取回订单回执，再继续选购。");
  }
  const existing = await existingOrder(db);
  if (existing) return recoverReceipt(key, existing, memberId);

  // Neither the request key nor a recoverable guest password is stored. Identical retries can recover a lost receipt.
  const queryPassword = receiptPassword(key, fingerprint);
  const [gateway, siteUrl, config] = await Promise.all([
    getActiveGateway(), getSiteUrl(), getConfig(),
  ]);
  const queryPasswordHash = gateway ? await hashQueryPassword(queryPassword) : null;

  const place = () => db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${checkoutKeyHash}, 0))`);
    const concurrent = await existingOrder(tx);
    if (concurrent) return { order: concurrent, replay: true as const };
    if (queryPasswordHash === null) throw new OrderError("NO_PAYMENT_CHANNEL", "收款通道暂不可用，请稍后再试或联系客服");
    const lines = await readLines(tx, items);
    const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
    if (totalCents < 1 || totalCents > 99_999_999) throw new OrderError("INVALID_INPUT", "订单金额超出网关收款范围");
    const [order] = await tx.insert(orders).values({
      orderNo: generateOrderNo(), email, checkoutKeyHash, checkoutFingerprint: fingerprint, queryPasswordHash,
      totalCents, note: note || null,
    }).returning({ id: orders.id, orderNo: orders.orderNo, totalCents: orders.totalCents });
    await tx.insert(orderItems).values(lines.map((line) => ({ ...line, orderId: order!.id })));
    if (memberId !== undefined) await tx.insert(orderOwners).values({ orderId: order!.id, buyerId: memberId });
    await reserveStock(tx, order!.id, lines);
    await notifyLowStockCrossings(tx, lines, config.lowStockThreshold);
    if (memberId !== undefined) await assertBuyerSession(memberId, tx);
    return { order: order!, replay: false as const, subject: lines.map((line) => line.productName).join(" + ") };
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
  if (result.replay) return recoverReceipt(key, result.order, memberId);
  const { order } = result;
  await startPaymentAttempt({
    gateway, siteUrl, orderId: order.id, orderNo: order.orderNo, amountCents: order.totalCents, subject: result.subject,
  });
  return readCheckoutReceipt(order.id, queryPassword, memberId);
}
