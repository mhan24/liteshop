import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { db } from "@/db";
import { cards, notifications, orders, skus, telegramCooldowns } from "@/db/schema";
import { encryptSecret } from "@/lib/secret-box";
import { createOrder, handlePaymentWebhook, resolveReconcilingAsPaid, resumePayment } from "@/server/orders";
import { flushNotifications, notifyLowStockCrossings, sendTestNotification } from "@/server/notify";
import { updateConfig } from "@/server/settings";
import { buildMockNotifyBody, mockAdapter } from "@/server/payments/mock";
import { countCardReads, recordOrderAudit, orderWithPayment, payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

const kinds = async () => (await db.select().from(notifications).orderBy(notifications.id)).map((n) => n.kind);

describe("运营通知", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("库存跌破阈值与售罄各只通知一次", async () => {
    await updateConfig({ lowStockThreshold: 3 });
    const { skuId } = await seedAutoProduct("ls1", 4);
    await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] }); // 4 → 3：未跌破
    expect(await kinds()).toEqual([]);
    await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] }); // 3 → 2：跌破
    await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] }); // 2 → 1：不重复
    expect(await kinds()).toEqual(["stock_low"]);
    await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] }); // 1 → 0：售罄
    const all = await db.select().from(notifications);
    expect(all.map((n) => n.kind)).toEqual(["stock_low", "stock_low"]);
    expect(all[1]!.text).toContain("已售罄");
  });

  it("高库存规格的预警检查只需找到阈值张可用卡密，阈值为零仍会提醒售罄", async () => {
    const { skuId, batchId } = await seedAutoProduct("bulk-stock", 0);
    await db.execute(sql`INSERT INTO cards(sku_id,batch_id,content) SELECT ${skuId}, ${batchId}, 'bulk-' || n FROM generate_series(1,1000) n`);
    await db.execute(sql`ANALYZE cards, skus`);
    await db.transaction(async (tx) => {
      const capture = vi.spyOn(pg.Client.prototype, "query");
      for (const threshold of [5, 0]) {
        await notifyLowStockCrossings(tx, [{ skuId, quantity: 1 }], threshold);
        expect(await countCardReads(capture.mock.lastCall!)).toBe(Math.max(1, threshold));
      }
      capture.mockRestore();
      await tx.delete(cards);
      await notifyLowStockCrossings(tx, [{ skuId, quantity: 1 }], 0);
    });
    expect(await kinds()).toEqual(["stock_low"]);
  });

  it("一笔订单同时售罄 20 个规格时一次入队，每个规格都有独立通知", async () => {
    const { productId, skuId } = await seedAutoProduct("last-card", 1);
    const manual = await db.insert(skus).values(Array.from({ length: 19 }, (_, index) => ({
      productId, code: `service-${index}`, name: "服务", priceCents: 100, fulfillmentType: "manual" as const, manualStock: 1,
    }))).returning({ id: skus.id, code: skus.code });
    const capture = vi.spyOn(pg.Client.prototype, "query");
    await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [skuId, ...manual.map(row => row.id)].map(id => ({ skuId: id, unitPriceCents: 100, quantity: 1 })) });
    const writes = capture.mock.calls.filter(([query]) => {
      const text = typeof query === "string" ? query : (query as { text?: string }).text;
      return text?.startsWith('insert into "notifications"');
    });
    expect(writes).toHaveLength(1);
    const notices = await db.select().from(notifications).where(eq(notifications.kind, "stock_low"));
    expect(notices.map(row => row.text.split("\n")[0]).sort()).toEqual(
      ["last-card", ...manual.map(row => row.code)].map(code => `📦 商品已售罄：${code}`).sort()
    );
  });

  it("网关结果未知 → 待核实通知（含原因）", async () => {
    const { skuId } = await seedAutoProduct("rc1", 20);
    vi.spyOn(mockAdapter, "createPayment").mockResolvedValueOnce({ kind: "unknown", message: "网关超时" });
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const [n] = await db.select().from(notifications);
    expect(n?.kind).toBe("order_reconciling");
    expect(n?.text).toContain(r.orderNo);
    expect(n?.text).toContain("网关超时");
  });

  it("已付款但卡密不足 → 通知；人工确认到账卡密不足同样通知", async () => {
    const { skuId } = await seedAutoProduct("pu1", 5);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const { order } = await orderWithPayment(r.orderNo);
    await db.delete(cards).where(eq(cards.reservedOrderId, order.id));
    await db.delete(cards); // 清空库存，补锁也失败
    await expect(payOrderWithMock(r.orderNo)).rejects.toThrow();
    expect(await kinds()).toContain("paid_undelivered");

    const { skuId: secondSku } = await seedAutoProduct("pu2", 1);
    vi.spyOn(mockAdapter, "createPayment").mockResolvedValueOnce({ kind: "unknown", message: "x" });
    const r2 = await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId: secondSku, unitPriceCents: 100, quantity: 1 }] });
    await db.delete(cards);
    await resolveReconcilingAsPaid(r2.orderNo, recordOrderAudit);
    expect((await kinds()).filter((k) => k === "paid_undelivered")).toHaveLength(2);
  });

  it("延迟到账通知，网关重复推送不重复通知", async () => {
    const { skuId } = await seedAutoProduct("lt1", 20);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const { order, payment: first } = await orderWithPayment(r.orderNo);
    await resumePayment(r.orderNo, "a@test.dev", r.queryPassword);
    const body = buildMockNotifyBody({ orderNo: r.orderNo, providerRef: first.providerRef!, amountCents: order.totalCents, status: 2 });
    await handlePaymentWebhook("mock", body);
    await handlePaymentWebhook("mock", body);
    expect((await kinds()).filter((k) => k === "payment_late")).toHaveLength(1);
  });

  it("业务回滚时不产生通知（与业务同一事务）", async () => {
    await updateConfig({ lowStockThreshold: 10 });
    const { skuId } = await seedAutoProduct("rb1", 2);
    await expect(createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 5 }] })).rejects.toThrow();
    expect(await kinds()).toEqual([]);
    expect(await db.select().from(orders)).toHaveLength(0);
  });

  it("投递：未配置时跳过；成功标记已发；失败重试且错误信息不含令牌", async () => {
    await db.insert(notifications).values(["a", "b", "c", "d"].map((text) => ({ kind: "test" as const, text })));
    expect((await flushNotifications()).skipped).toBe(true);

    await updateConfig({ telegramEnabled: true, telegramBotTokenEnc: encryptSecret("SECRET-TOKEN"), telegramChatId: "123" });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockRejectedValueOnce(new Error("connect failed https://api.telegram.org/botSECRET-TOKEN/sendMessage"))
      .mockResolvedValueOnce(Response.json({ ok: false, error_code: 400, description: "Bad Request: invalid\0text" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ ok: "false", description: "upstream /botSECRET-TOKEN/sendMessage" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await flushNotifications()).toEqual({ sent: 1, failed: 3, skipped: false });
    expect(String(fetchMock.mock.calls[0]![0])).toContain("SECRET-TOKEN");
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
    const rows = await db.select().from(notifications).orderBy(notifications.id);
    expect(rows[0]!.sentAt).not.toBeNull();
    expect(rows[1]!.attempts).toBe(1);
    expect(rows[1]!.lastError).not.toContain("SECRET-TOKEN");
    expect(rows[2]).toMatchObject({ attempts: 1, sentAt: null, lastError: "HTTP 400 Bad Request: invalid�text" });
    expect(rows[3]).toMatchObject({ attempts: 1, sentAt: null, lastError: "HTTP 200 upstream /bot***/sendMessage" });
  });

  it("Telegram 令牌失效、群组不存在或迁移时保留积压通知，修好设置后继续发送", async () => {
    await updateConfig({ telegramEnabled: true, telegramBotTokenEnc: encryptSecret("TEST-TOKEN"), telegramChatId: "123" });
    await db.insert(notifications).values(["a", "b"].map((text) => ({ kind: "test" as const, text, attempts: 4 })));
    const failures = [
      { status: 401, description: "Unauthorized" },
      { status: 404, description: "Not Found" },
      { status: 403, description: "Forbidden: bot was kicked from the group chat" },
      { status: 400, description: "Bad Request: chat not found" },
      { status: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -100123 } },
      { status: 403, description: "denied TEST-TOKEN" },
    ];
    let reply: (typeof failures)[number] | undefined;
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(reply?.status ?? 200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(reply ? { ok: false, error_code: reply.status, description: reply.description, parameters: reply.parameters } : { ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sendMessage`;
    const localFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (_input: string, init: RequestInit) => localFetch(url, init));
    try {
      for (const failure of failures) {
        reply = failure;
        expect(await flushNotifications()).toEqual({ sent: 0, failed: 1, skipped: false });
        if (failure.parameters) {
          const [first] = await db.select().from(notifications).orderBy(notifications.id);
          expect(first!.lastError).toContain(String(failure.parameters.migrate_to_chat_id));
        }
      }
      expect(requests).toBe(failures.length);
      const rows = await db.select().from(notifications).orderBy(notifications.id);
      expect(rows.map((row) => row.attempts)).toEqual([4, 4]);
      expect(rows[0]).toMatchObject({ sentAt: null, leaseUntil: null, lastError: "HTTP 403 denied ***" });
      expect(rows[1]).toMatchObject({ sentAt: null, leaseUntil: null, lastError: null });
      await updateConfig({ telegramBotTokenEnc: encryptSecret("NEW-TOKEN"), telegramChatId: "456" });
      reply = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(await flushNotifications()).toEqual({ sent: 0, failed: 1, skipped: false });
      expect((await db.select().from(notifications)).map(row => row.attempts)).toEqual([4, 4]);
      await new Promise<void>((resolve) => server.listen(Number(new URL(url).port), "127.0.0.1", resolve));
      expect(await flushNotifications()).toEqual({ sent: 2, failed: 0, skipped: false });
      expect(requests).toBe(failures.length + 2);
      expect((await db.select().from(notifications)).every((row) => row.sentAt && row.attempts === 4 && row.lastError === null)).toBe(true);
    } finally {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it.each([500, 503, "DEPTH_ZERO_SELF_SIGNED_CERT"])("Telegram 通道故障 %s 时每轮暂停，恢复后补发未过期的通知", async (status) => {
    await updateConfig({ telegramEnabled: true, telegramBotTokenEnc: encryptSecret("TEST"), telegramChatId: "123" });
    await db.insert(notifications).values(["a", "b"].map(text => ({ kind: "test" as const, text, attempts: 4 })));
    const post = vi.fn(async () => {
      if (typeof status === "string")
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("certificate"), { code: status }) });
      return new Response("Service unavailable", { status });
    });
    vi.stubGlobal("fetch", post);
    for (let i = 0; i < 5; i++) await flushNotifications();
    expect((await db.select().from(notifications)).map(row => row.attempts)).toEqual([4, 4]);
    expect(post).toHaveBeenCalledTimes(5);
    post.mockImplementation(async () => Response.json({ ok: true }));
    expect(await flushNotifications()).toEqual({ sent: 2, failed: 0, skipped: false });
  });

  it("Telegram 慢响应耗尽时间预算后，余下通知留待下一轮", async () => {
    await updateConfig({ telegramEnabled: true, telegramBotTokenEnc: encryptSecret("TEST"), telegramChatId: "123" });
    await db.insert(notifications).values(["a", "b", "c"].map((text) => ({ kind: "test" as const, text })));
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    vi.stubGlobal("fetch", vi.fn(async () => {
      elapsed += 8_000;
      return Response.json({ ok: true });
    }));
    expect(await flushNotifications()).toEqual({ sent: 2, failed: 0, skipped: false });
    const rows = await db.select().from(notifications).orderBy(notifications.id);
    expect(rows[2]).toMatchObject({ sentAt: null, attempts: 0 });
    expect(await flushNotifications()).toEqual({ sent: 1, failed: 0, skipped: false });
  });

  it("Telegram 回执超限时不把通知标记为已送达", async () => {
    await updateConfig({ telegramEnabled: true, telegramBotTokenEnc: encryptSecret("TEST-TOKEN"), telegramChatId: "123" });
    await db.insert(notifications).values({ kind: "test", text: "测试" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, result: "字".repeat(24_000) })));
    expect(await flushNotifications()).toMatchObject({ sent: 0, failed: 1 });
    const [row] = await db.select().from(notifications);
    expect(row).toMatchObject({ sentAt: null, attempts: 1 });
  });

  it("Telegram 限流时保留整批通知和重试次数，同一目标的后台测试也等待恢复", async () => {
    const settings = { telegramEnabled: true, telegramBotTokenEnc: encryptSecret("345:private"), telegramChatId: "123" };
    await updateConfig(settings);
    await db.insert(notifications).values(["a", "b"].map((text) => ({ kind: "test" as const, text, attempts: 4 })));
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      ok: false, error_code: 429, parameters: { retry_after: 600 },
    }, { status: 429 })));
    vi.stubGlobal("fetch", fetchMock);
    const started = Date.now();
    const deferred = { sent: 0, failed: 0, skipped: true };
    expect(await flushNotifications()).toEqual(deferred);
    expect(await flushNotifications()).toEqual(deferred);
    expect(await sendTestNotification()).toMatchObject({ ok: false, rateLimited: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await db.select().from(notifications)).map((n) => n.attempts)).toEqual([4, 4]);
    // 换收信目标可以立即测试；换回后原目标仍在冷却。
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ ok: true })));
    await updateConfig({ telegramChatId: "456" });
    expect((await sendTestNotification()).ok).toBe(true);
    await updateConfig({ ...settings, telegramBotTokenEnc: encryptSecret("345:rotated") });
    expect(await sendTestNotification()).toMatchObject({ ok: false, rateLimited: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [saved] = await db.select().from(telegramCooldowns);
    expect(saved!.retryAt.getTime()).toBeGreaterThanOrEqual(started + 600_000);
    expect(saved!.target).toMatch(/^[a-f0-9]{64}$/);
    await db.update(telegramCooldowns).set({ retryAt: new Date(0) });
    expect(await flushNotifications()).toEqual({ sent: 2, failed: 0, skipped: false });
    expect((await db.select().from(notifications)).every((n) => n.sentAt && n.attempts === 4)).toBe(true);
  });

  it("并发请求收到不同的限流期限时，后到的短期限不能覆盖长的", async () => {
    await updateConfig({ telegramEnabled: true, telegramBotTokenEnc: encryptSecret("345:private"), telegramChatId: "123" });
    const entered = Promise.withResolvers<void>();
    const shortResponse = Promise.withResolvers<Response>();
    const fetchMock = vi.fn().mockImplementationOnce(() => {
      entered.resolve();
      return shortResponse.promise;
    }).mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "720" } }));
    vi.stubGlobal("fetch", fetchMock);
    const started = Date.now();
    const first = sendTestNotification();
    try {
      await entered.promise;
      expect(await sendTestNotification()).toMatchObject({ rateLimited: true });
    } finally {
      shortResponse.resolve(Response.json({ error_code: 429, parameters: { retry_after: 3 } }));
      await first;
    }
    const [saved] = await db.select().from(telegramCooldowns);
    expect(saved!.retryAt.getTime()).toBeGreaterThanOrEqual(started + 720_000);
  });
});
