import nodemailer from "nodemailer";
import addressparser from "nodemailer/lib/addressparser";
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { diagnosticText } from "@/lib/postgres-text";
import { deliveries, orders } from "@/db/schema";
import { readConfig, smtpConfig, type SmtpConfig } from "./settings";
import { leaseAvailable, nextLease, readySince } from "./queue-lease";
/** 邮件通知：交付内容发送 + 重试（deliveries 表持久化 attempts，cron 兜底重投） */

export interface SendResult {
  ok: boolean;
  error?: string;
  channelUnavailable?: boolean;
}

function createTransport(cfg: SmtpConfig) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: !!cfg.user && !cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
  });
}

export function validSmtpSender(from: string) {
  if (/[\r\n]/.test(from)) return false;
  const addresses = addressparser(from);
  const mailbox = addresses[0]?.address;
  return addresses.length === 1 && !!mailbox && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(mailbox);
}

export function smtpReady(cfg: SmtpConfig) {
  return cfg.enabled && !!cfg.host && validSmtpSender(cfg.from) && (!cfg.user || !!cfg.pass);
}

// Nodemailer 用 ESOCKET 包装直接 TLS 的握手错误；正文提交后的断线仍按单封计算。
const smtpSetupErrors = new Set([
  "ECONNREFUSED", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

export async function sendMail(cfg: SmtpConfig, to: string, subject: string, text: string): Promise<SendResult> {
  if (!smtpReady(cfg)) {
    return { ok: false, error: "SMTP 未启用或配置不完整" };
  }
  try {
    const transport = createTransport(cfg);
    await transport.sendMail({
      signal: AbortSignal.timeout(15_000),
      from: cfg.from,
      to,
      subject,
      text,
    });
    return { ok: true };
  } catch (err) {
    if (err instanceof Error) {
      const { code, originalCode, responseCode, response, command } = err as Error & {
        code?: string; originalCode?: string; responseCode?: number; response?: string; command?: string;
      };
      if (code === "EAUTH" || (command === "MAIL FROM" && responseCode === 530))
        return { ok: false, error: "SMTP 认证失败，请核对邮件服务器凭据及连接设置", channelUnavailable: true };
      if (command === "MAIL FROM" && /^\d{3}[ -][45]\.1\.[78]\b/.test(response ?? ""))
        return { ok: false, error: "SMTP 拒绝发件地址，请核对发件邮箱及其域名", channelUnavailable: true };
      if (command === "MAIL FROM" && /^4\d\d[ -]4\.3\.[012]\b/.test(response ?? ""))
        return { ok: false, error: "SMTP 发件服务暂时不可用，请稍后重试", channelUnavailable: true };
      // 发件服务器在问候阶段就拒绝连接，此时还没有提交任何收件地址。
      if ((code === "ECONNECTION" && command === "EHLO") ||
          (code === "EPROTOCOL" && (command === "HELO" || (command === "CONN" && err.message.startsWith("Invalid greeting.")))))
        return { ok: false, error: "SMTP 服务器拒绝建立邮件会话，请核对邮件服务器和连接设置", channelUnavailable: true };
      if (responseCode === 421 || code === "EDNS" || code === "ETLS" || (originalCode && smtpSetupErrors.has(originalCode)))
        return { ok: false, error: "无法连接 SMTP 服务，请检查邮件服务器和连接设置", channelUnavailable: true };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 交付邮件（内容即卡密文本） */
function sendDeliveryEmail(orderNo: string, email: string, content: string, cfg: SmtpConfig, siteName: string): Promise<SendResult> {
  const text = [
    `您在 ${siteName} 的订单有新的交付内容。`,
    "",
    `订单号：${orderNo}`,
    "",
    "商品交付内容（请妥善保存）：",
    "",
    content,
    "",
    "—",
    "如需再次查看，请访问商店「订单查询」页，凭订单号、下单邮箱和查单密码查询。",
  ].join("\n");
  return sendMail(cfg, email, `【${siteName}】订单有新交付 · ${orderNo}`, text);
}

/** 发送测试邮件（后台 SMTP 设置） */
export async function sendTestEmail(to: string): Promise<SendResult> {
  const config = await readConfig();
  const cfg = smtpConfig(config);
  const siteName = config.siteName || "liteshop";
  return sendMail(cfg, to, `【${siteName}】SMTP 测试邮件`, "这是一封测试邮件。收到此邮件说明 SMTP 配置正常，后续卡密将按此通道发送。");
}

/** 维护锁保护单轮投递，超出本轮时间预算的邮件留待下一轮。 */
export async function flushDeliveryEmails(limit = 50, signal?: AbortSignal): Promise<{ sent: number; failed: number }> {
  if (!smtpReady(smtpConfig(await readConfig()))) return { sent: 0, failed: 0 };
  const ready = and(isNull(deliveries.emailSentAt), lt(deliveries.emailAttempts, 5), leaseAvailable(deliveries.emailLeaseUntil));
  const paidOrder = and(eq(orders.id, deliveries.orderId), inArray(orders.status, ["paid", "completed"]));
  const rows = await db.select({
    id: deliveries.id, leaseUntil: deliveries.emailLeaseUntil,
  }).from(deliveries).innerJoin(orders, paidOrder)
    .where(ready)
    .orderBy(readySince(deliveries.emailLeaseUntil, deliveries.createdAt), asc(deliveries.id)).limit(limit);
  const deadline = performance.now() + 15_000;
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    if (performance.now() >= deadline) break;
    signal?.throwIfAborted();
    const id = eq(deliveries.id, row.id);
    const [claim] = await db.update(deliveries).set({ emailLeaseUntil: nextLease }).from(orders)
      .where(and(id, ready, paidOrder))
      .returning({ until: deliveries.emailLeaseUntil, content: deliveries.content, orderNo: orders.orderNo, email: orders.email });
    if (!claim) continue;
    const owned = and(id, eq(deliveries.emailLeaseUntil, claim.until!));
    const config = await readConfig();
    const cfg = smtpConfig(config);
    if (!smtpReady(cfg)) {
      await db.update(deliveries).set({ emailLeaseUntil: row.leaseUntil }).where(owned);
      break;
    }
    signal?.throwIfAborted();
    const result = claim.content.trim()
      ? await sendDeliveryEmail(claim.orderNo, claim.email, claim.content, cfg, config.siteName || "liteshop")
      : { ok: false, error: "交付内容为空" };
    if (result.channelUnavailable) {
      // 同一通道的故障等下一轮再试，保留每个收件人的投递次数。
      await db.update(deliveries).set({ emailLeaseUntil: row.leaseUntil, emailError: result.error }).where(owned);
      failed++;
      break;
    } else if (result.ok) {
      await db.update(deliveries).set({ emailSentAt: new Date(), emailError: null, emailLeaseUntil: null })
        .where(and(id, isNull(deliveries.emailSentAt)));
      sent += 1;
    } else {
      await db.update(deliveries).set({
        emailAttempts: sql`${deliveries.emailAttempts} + 1`, emailError: diagnosticText(result.error ?? "unknown", 500),
        emailLeaseUntil: sql`statement_timestamp()`,
      }).where(owned);
      failed += 1;
    }
  }
  return { sent, failed };
}
