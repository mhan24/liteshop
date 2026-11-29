import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { deliveries, notifications } from "@/db/schema";
import * as mail from "@/server/mail";
import * as notify from "@/server/notify";
import { createOrder } from "@/server/orders";
import { updateConfig } from "@/server/settings";
import { resetDb, seedAutoProduct, payOrderWithMock, orderWithPayment } from "../helpers";
import { POST } from "@/app/api/cron/maintenance/route";

const smtpSend = vi.hoisted(() => vi.fn());
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: smtpSend }) } }));

/** 回归：cron 密钥只接受 Authorization 头（不再接受会进访问日志的 ?key=） */
describe("维护任务鉴权", () => {
  const url = "http://localhost/api/cron/maintenance";
  afterEach(() => vi.restoreAllMocks());

  it("缺少或错误的 Bearer 令牌返回 403", async () => {
    expect((await POST(new Request(url, { method: "POST" }))).status).toBe(403);
    expect((await POST(new Request(`${url}?key=test-cron-secret`, { method: "POST" }))).status).toBe(403);
    const wrong = new Request(url, { method: "POST", headers: { authorization: "Bearer nope" } });
    expect((await POST(wrong)).status).toBe(403);
  });

  it("正确令牌执行维护并返回结果", async () => {
    const ok = new Request(url, { method: "POST", headers: { authorization: "Bearer test-cron-secret" } });
    const res = await POST(ok);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("邮件任务抛错后仍通知和清理，通知完成前重叠的请求跳过", async () => {
    await resetDb();
    await db.insert(notifications).values({ kind: "test", text: "old", createdAt: new Date(0) });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const failure = new Error("mail queue unavailable");
    const send = vi.spyOn(mail, "flushDeliveryEmails").mockRejectedValueOnce(failure);
    vi.spyOn(notify, "flushNotifications").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { sent: 0, failed: 0, skipped: false };
    });
    const post = () => POST(new Request(url, { method: "POST", headers: { authorization: "Bearer test-cron-secret" } }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = post();
    try {
      await Promise.race([entered.promise, first.then(() => { throw new Error("维护提前结束"); })]);
      expect(await (await post()).json()).toMatchObject({ ok: true, skipped: true });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await first;
    }
    const response = await first;
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false });
    expect(log.mock.calls).toEqual([["[maintenance] 维护失败", "Error"]]);
    expect(await db.select().from(notifications)).toHaveLength(0);
    expect(await (await post()).json()).toMatchObject({ ok: true, emailSent: 0 });
  });

  it("SMTP 停用期间保留卡密邮件的重试次数", async () => {
    await resetDb();
    const { skuId } = await seedAutoProduct("mail-retry", 1);
    const result = await createOrder({ checkoutKey: crypto.randomUUID(), email: "a@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    await payOrderWithMock(result.orderNo);
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 0, failed: 0 });
    const { order } = await orderWithPayment(result.orderNo);
    const [delivery] = await db.select().from(deliveries).where(eq(deliveries.orderId, order.id));
    expect(delivery).toMatchObject({ emailAttempts: 0, emailSentAt: null });
  });

  it("单封慢邮件耗尽本轮预算时，剩余邮件下轮继续投递", async () => {
    await resetDb();
    const { skuId } = await seedAutoProduct("slow-smtp", 2);
    for (const email of ["first@test.dev", "next@test.dev"]) {
      const order = await createOrder({ checkoutKey: crypto.randomUUID(), email, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
      await payOrderWithMock(order.orderNo);
    }
    await updateConfig({ smtpEnabled: true, smtpHost: "smtp.test", smtpFrom: "shop@test.dev" });
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    smtpSend.mockImplementationOnce(async () => { elapsed += 15_000; }).mockResolvedValueOnce(undefined);
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 1, failed: 0 });
    expect(smtpSend).toHaveBeenCalledWith(expect.objectContaining({ to: "first@test.dev", signal: expect.any(AbortSignal) }));
    const remaining = await db.select().from(deliveries).orderBy(deliveries.id);
    expect(remaining[1]).toMatchObject({ emailAttempts: 0, emailSentAt: null });
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 1, failed: 0 });
    expect(smtpSend).toHaveBeenLastCalledWith(expect.objectContaining({ to: "next@test.dev" }));
  });
});
