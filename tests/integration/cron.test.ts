import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { db, pool } from "@/db";
import { deliveries, notifications, orders } from "@/db/schema";
import { encryptSecret } from "@/lib/secret-box";
import { env } from "@/lib/env";
import * as mail from "@/server/mail";
import * as notify from "@/server/notify";
import * as orderTasks from "@/server/orders";
import { createOrder } from "@/server/orders";
import { runMaintenance } from "@/server/maintenance";
import { updateConfig } from "@/server/settings";
import { resetDb, seedAutoProduct, payOrderWithMock, orderWithPayment } from "../helpers";
import { POST } from "@/app/api/cron/maintenance/route";

const smtpSend = vi.hoisted(() => vi.fn());
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: smtpSend }) } }));

it("独立 Worker 拒绝误拼或多余的参数", () => {
  for (const args of [["--once", "extra"], ["--onec"]]) {
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/worker.ts", ...args], {
      env: { ...process.env, DATABASE_URL: "postgres://unused@127.0.0.1:1/unused" },
      encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("[--once]");
  }
});

it("独立 Worker 连续收到停机信号后完成本轮数据库清理", async () => {
  await resetDb();
  const holder = await pool.connect();
  await holder.query("BEGIN");
  try {
    await holder.query("LOCK TABLE notify_logs IN ACCESS EXCLUSIVE MODE");
    const blocker = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    // 收到第一次信号后才发第二次，避免操作系统合并两个未处理的信号。
    const feedback = "data:text/javascript," + encodeURIComponent('process.once("SIGTERM", () => process.send("received"))');
    const worker = spawn(process.execPath, ["--import", feedback, "--import", "tsx", "scripts/worker.ts"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const exited = once(worker, "exit");
    try {
      await vi.waitFor(async () => {
        const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [blocker]);
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 8000 });
      const received = once(worker, "message");
      worker.kill("SIGTERM");
      await received;
      worker.kill("SIGTERM");
      await holder.query("COMMIT");
      expect(await exited).toEqual([0, null]);
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
      await exited;
    }
  } finally {
    holder.release(true);
  }
});

async function expireLockConnection(client: PoolClient) {
  const ended = new Promise<void>((resolve) => client.once("end", resolve));
  await client.query("SET idle_session_timeout = '100ms'");
  await ended;
}

async function seedDeliveryQueues() {
  await resetDb();
  const { skuId } = await seedAutoProduct("queue", 2);
  for (const email of ["first@test.dev", "second@test.dev"]) {
    const order = await createOrder({ checkoutKey: crypto.randomUUID(), email, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    await payOrderWithMock(order.orderNo);
  }
  await db.delete(notifications);
  await db.insert(notifications).values(["first", "second"].map((text) => ({ kind: "test" as const, text })));
  await updateConfig({ smtpEnabled: true, smtpHost: "smtp.test", smtpFrom: "shop@test.dev",
    telegramEnabled: true, telegramBotTokenEnc: encryptSecret("345:local"), telegramChatId: "123" });
}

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

  it("首个邮箱持续收到 421 时下一轮先投递其他买家", async () => {
    await seedDeliveryQueues();
    smtpSend.mockReset().mockImplementation(async ({ to }) => {
      if (to === "first@test.dev")
        throw Object.assign(new Error("temporarily unavailable"), { responseCode: 421, command: "RCPT TO" });
    });
    expect(await mail.flushDeliveryEmails(1)).toEqual({ sent: 0, failed: 1 });
    expect(await mail.flushDeliveryEmails(1)).toEqual({ sent: 1, failed: 0 });
    const [first, second] = await db.select().from(deliveries).orderBy(deliveries.id);
    expect(first).toMatchObject({ emailAttempts: 0, emailSentAt: null });
    expect(second!.emailSentAt).toBeInstanceOf(Date);
  });

  it("旧设置里的无效发件人不会消耗交付邮件，修正后补发", async () => {
    await seedDeliveryQueues();
    await updateConfig({ smtpFrom: "Shop<sender>" });
    smtpSend.mockReset().mockRejectedValue(new Error("invalid sender"));
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 0, failed: 0 });
    expect(smtpSend).not.toHaveBeenCalled();
    const pending = await db.select().from(deliveries);
    expect(pending.every(row => row.emailAttempts === 0 && row.emailSentAt === null)).toBe(true);
    await updateConfig({ smtpFrom: "商城 订单 <shop@test.dev>" });
    smtpSend.mockResolvedValue({});
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 2, failed: 0 });
    expect(smtpSend).toHaveBeenCalledTimes(2);
  });

  it("邮件队列跳过未确认付款的交付，较早的异常记录不会挡住后面的订单", async () => {
    await seedDeliveryQueues();
    smtpSend.mockReset().mockResolvedValue({});
    const first = eq(orders.email, "first@test.dev");
    for (const status of ["pending", "closed", "reconciling"] as const) {
      await db.update(orders).set({ status }).where(first);
      await mail.flushDeliveryEmails(1);
      expect(smtpSend.mock.calls.map(([m]) => m.to)).toEqual(["second@test.dev"]);
    }
    const [held] = await db.select().from(deliveries).orderBy(deliveries.id);
    expect(held).toMatchObject({ emailSentAt: null, emailAttempts: 0, emailLeaseUntil: null });
    await db.update(orders).set({ status: "paid" }).where(first);
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 1, failed: 0 });
    expect(smtpSend.mock.lastCall![0].to).toBe("first@test.dev");
  });

  it("邮件入选后付款状态发生变化，领取该封邮件时重新核对", async () => {
    await seedDeliveryQueues();
    smtpSend.mockReset().mockResolvedValue({}).mockImplementationOnce(async () => {
      await db.update(orders).set({ status: "reconciling" }).where(eq(orders.email, "second@test.dev"));
    });
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 1, failed: 0 });
    expect(smtpSend.mock.calls.map(([m]) => m.to)).toEqual(["first@test.dev"]);
  });

  it("发件阶段的邮件大小限制只计入该封邮件，后续交付照常发送", async () => {
    await seedDeliveryQueues();
    smtpSend.mockReset().mockResolvedValue({}).mockRejectedValueOnce(Object.assign(new Error("size limit"), {
      command: "MAIL FROM", responseCode: 452, response: "452 4.3.4 Message too big",
    }));
    expect(await mail.flushDeliveryEmails()).toEqual({ sent: 1, failed: 1 });
    const [large, sent] = await db.select().from(deliveries).orderBy(deliveries.id);
    expect(large).toMatchObject({ emailSentAt: null, emailAttempts: 1 });
    expect(sent?.emailSentAt).toBeInstanceOf(Date);
  });

  it("SMTP 密码解不开或被服务器拒绝时保留整批交付邮件，修正后仍可发送", async () => {
    await seedDeliveryQueues();
    await updateConfig({ smtpUser: "shop", smtpPassEnc: encryptSecret("old-password") });
    const secret = env.AUTH_SECRET;
    smtpSend.mockReset().mockRejectedValue(Object.assign(new Error("535 Authentication failed"), { code: "EAUTH" }));
    try {
      env.AUTH_SECRET = "rotated-test-secret-abcdef0123456789";
      expect(await mail.flushDeliveryEmails()).toEqual({ sent: 0, failed: 0 });
      expect(smtpSend).not.toHaveBeenCalled();
      await updateConfig({ smtpPassEnc: encryptSecret("wrong-password") });
      for (let i = 0; i < 5; i++) {
        expect(await mail.flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
      }
      expect(smtpSend).toHaveBeenCalledTimes(5);
      expect((await db.select().from(deliveries)).every((d) => d.emailAttempts === 0 && !d.emailSentAt && !d.emailLeaseUntil)).toBe(true);
      await updateConfig({ smtpPassEnc: encryptSecret("correct-password") });
      smtpSend.mockResolvedValue(undefined);
      expect(await mail.flushDeliveryEmails()).toEqual({ sent: 2, failed: 0 });
    } finally {
      env.AUTH_SECRET = secret;
    }
  });

  it("扫单期间丢锁时不启动邮件或通知阶段", async () => {
    await resetDb();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(orderTasks, "sweepExpired").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { closedOrders: [] };
    });
    const email = vi.spyOn(mail, "flushDeliveryEmails");
    const telegram = vi.spyOn(notify, "flushNotifications");
    const lockClient = new Promise<PoolClient>((resolve) => pool.once("acquire", resolve));
    const result = runMaintenance();
    try {
      await entered.promise;
      await expireLockConnection(await lockClient);
    } finally {
      release.resolve();
      await expect(result).rejects.toMatchObject({ code: "57P05" });
    }
    expect(email).not.toHaveBeenCalled();
    expect(telegram).not.toHaveBeenCalled();
  });

  it.each([
    { label: "有效时跳过在途消息", expired: false },
    { label: "到期后重新领取，迟到的失败不能覆盖成功", expired: true },
  ])("投递中丢锁后接手邮件与通知，逐条租约$label", async ({ expired }) => {
    await seedDeliveryQueues();
    const mailing = Promise.withResolvers<void>();
    const notifying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    smtpSend.mockReset().mockResolvedValue(undefined).mockImplementationOnce(async () => {
      mailing.resolve();
      await release.promise;
      if (expired) throw new Error("上一轮的 SMTP 失败回执");
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }))
      .mockImplementationOnce(async () => {
        notifying.resolve();
        await release.promise;
        return Response.json({ ok: !expired }, { status: expired ? 503 : 200 });
      });
    const lockClient = new Promise<PoolClient>((resolve) => pool.once("acquire", resolve));
    const result = runMaintenance();
    try {
      await Promise.all([mailing.promise, notifying.promise]);
      await expireLockConnection(await lockClient);
      if (expired) {
        await db.update(deliveries).set({ emailLeaseUntil: new Date(0) });
        await db.update(notifications).set({ leaseUntil: new Date(0) });
      }
      // 旧外部回执仍然在途，此时启动接手的维护轮次。
      expect(await runMaintenance()).toMatchObject({ emailSent: expired ? 2 : 1, notifySent: expired ? 2 : 1 });
    } finally {
      release.resolve();
      await expect(result).rejects.toMatchObject({ code: "57P05" });
    }
    const expected = expired ? ["first", "first", "second"] : ["first", "second"];
    expect(smtpSend.mock.calls.map(([m]) => m.to.split("@")[0])).toEqual(expected);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text)).toEqual(expected);
    expect((await db.select().from(deliveries)).every((d) =>
      d.emailSentAt && !d.emailLeaseUntil && !d.emailError && d.emailAttempts === 0)).toBe(true);
    expect((await db.select().from(notifications)).every((n) =>
      n.sentAt && !n.leaseUntil && !n.lastError && n.attempts === 0)).toBe(true);
  });

  it("首件在途时后台停用 SMTP、更换 Telegram 群，后续件使用已保存的配置", async () => {
    await seedDeliveryQueues();
    const mailing = Promise.withResolvers<void>();
    const notifying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    smtpSend.mockReset().mockResolvedValue(undefined).mockImplementationOnce(async () => {
      mailing.resolve();
      await release.promise;
    });
    const posted = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }))
      .mockImplementationOnce(async () => {
        notifying.resolve();
        await release.promise;
        return Response.json({ ok: true });
      });
    const run = runMaintenance();
    try {
      await Promise.all([mailing.promise, notifying.promise]);
      // Web 与 worker 是独立进程，Web 保存设置不会清除 worker 的内存缓存。
      await pool.query(`UPDATE app_config SET data = data || '{"smtpEnabled":false,"telegramChatId":"456"}'::jsonb WHERE id = 1`);
    } finally {
      release.resolve();
      await run;
    }
    expect(await run).toMatchObject({ emailSent: 1, emailFailed: 0, notifySent: 2, notifyFailed: 0 });
    expect(posted.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).chat_id)).toEqual(["123", "456"]);
    expect(smtpSend.mock.calls.map(([m]) => m.to)).toEqual(["first@test.dev"]);
    const [, queued] = await db.select().from(deliveries).orderBy(deliveries.id);
    expect(queued).toMatchObject({ emailSentAt: null, emailAttempts: 0, emailLeaseUntil: null });
    await updateConfig({ smtpEnabled: true });
    expect(await runMaintenance()).toMatchObject({ emailSent: 1, notifySent: 0 });
    expect(smtpSend.mock.calls.map(([m]) => m.to)).toEqual(["first@test.dev", "second@test.dev"]);
  });

  it("投递名额耗尽后，失败件排在已有邮件和通知之后、新件之前重试", async () => {
    await seedDeliveryQueues();
    smtpSend.mockReset().mockRejectedValueOnce(new Error("临时拒收")).mockResolvedValue(undefined);
    const posted = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }));
    const flush = () => Promise.all([mail.flushDeliveryEmails(1), notify.flushNotifications(1)]);
    expect(await flush()).toMatchObject([{ failed: 1 }, { failed: 1 }]);
    const { skuId } = await seedAutoProduct("later", 20);
    const order = await createOrder({ checkoutKey: crypto.randomUUID(), email: "third@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    await payOrderWithMock(order.orderNo);
    await db.insert(notifications).values({ kind: "test", text: "third" });
    expect(await flush()).toMatchObject([{ sent: 1 }, { sent: 1 }]);
    expect(await flush()).toMatchObject([{ sent: 1 }, { sent: 1 }]);
    expect(await flush()).toMatchObject([{ sent: 1 }, { sent: 1 }]);
    const expected = ["first", "second", "first", "third"];
    expect(smtpSend.mock.calls.map(([m]) => m.to)).toEqual(expected.map((name) => `${name}@test.dev`));
    expect(posted.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text)).toEqual(expected);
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
