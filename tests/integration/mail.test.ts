import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { db } from "@/db";
import { deliveries } from "@/db/schema";
import { encryptSecret } from "@/lib/secret-box";
import { flushDeliveryEmails } from "@/server/mail";
import { createOrder } from "@/server/orders";
import { updateConfig } from "@/server/settings";
import { payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

it("SMTP 停机或 TLS 握手失败保留重试次数，拒收及正文提交后断线只消耗该封次数", async () => {
  await resetDb();
  const { skuId } = await seedAutoProduct("mail-recovery", 3);
  for (const email of ["gone@test.dev", "unconfirmed@test.dev", "buyer@test.dev"]) {
    const order = await createOrder({ checkoutKey: crypto.randomUUID(), email, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    await payOrderWithMock(order.orderNo);
  }
  await db.update(deliveries).set({ emailAttempts: 4 });
  let mode: "unavailable" | "greeting-only" | "deny-greeting" | "deny-hello" | "auth-required" | "tls-unavailable" | "bad-sender" | "sender-outage" | "ready" = "unavailable";
  let tlsRequests = 0;
  let accepted = 0;
  let unconfirmed = 0;
  let connections = 0;
  const smtp = createServer(socket => {
    connections++;
    if (mode === "unavailable") { socket.end("421 Service temporarily unavailable\r\n"); return; }
    if (mode === "deny-greeting") { socket.end("554 No SMTP service here\r\n"); return; }
    socket.write("220 localhost ready\r\n");
    if (mode === "greeting-only") { socket.resume(); return; }
    let data = false;
    let dropAfterData = false;
    createInterface({ input: socket }).on("line", line => {
      if (data) {
        if (line !== ".") return;
        data = false;
        if (dropAfterData) { unconfirmed++; socket.destroy(); return; }
        accepted++;
        socket.write("250 queued\r\n");
      } else if (mode === "deny-hello" && /^(EHLO|HELO) /.test(line)) socket.write("550 Client not permitted\r\n");
      else if (mode === "tls-unavailable" && line === "STARTTLS") {
        tlsRequests++;
        socket.write("454 TLS unavailable\r\n");
      } else if (mode === "auth-required" && line.startsWith("MAIL FROM:")) socket.write("530 5.7.0 Authentication required\r\n");
      else if (mode === "bad-sender" && line.startsWith("MAIL FROM:")) socket.write("550 5.1.8 Bad sender's system address\r\n");
      else if (mode === "sender-outage" && line.startsWith("MAIL FROM:")) socket.write("451 4.3.0 Temporary mail system failure\r\n");
      else if (line.startsWith("RCPT TO:<gone@")) socket.write("550 No such\0mailbox\r\n");
      else if (line.startsWith("RCPT TO:<unconfirmed@")) { dropAfterData = true; socket.write("250 OK\r\n"); }
      else if (line === "DATA") { data = true; socket.write("354 End with a dot\r\n"); }
      else if (line === "QUIT") socket.end("221 Bye\r\n");
      else socket.write("250 OK\r\n");
    });
  });
  await new Promise<void>(resolve => smtp.listen(0, "127.0.0.1", resolve));
  const port = (smtp.address() as AddressInfo).port;
  try {
    await updateConfig({ smtpEnabled: true, smtpHost: "127.0.0.1", smtpPort: port,
      smtpSecure: false, smtpFrom: "shop@test.dev" });
    for (let i = 0; i < 5; i++) await flushDeliveryEmails();
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    expect(connections).toBe(5);
    await new Promise<void>(resolve => smtp.close(() => resolve()));
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    await new Promise<void>(resolve => smtp.listen(port, "127.0.0.1", resolve));
    mode = "greeting-only";
    await updateConfig({ smtpSecure: true });
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    mode = "tls-unavailable";
    await updateConfig({ smtpSecure: false, smtpUser: "test", smtpPassEnc: encryptSecret("test-only") });
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    expect(tlsRequests).toBe(1);
    expect(accepted).toBe(0);
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    mode = "deny-hello";
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    mode = "auth-required";
    await updateConfig({ smtpUser: "", smtpPassEnc: "" });
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    mode = "bad-sender";
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    mode = "sender-outage";
    const beforeOutage = connections;
    expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
    expect(connections - beforeOutage).toBe(1);
    expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    for (mode of ["deny-greeting", "deny-hello"] as const) {
      const before = connections;
      expect(await flushDeliveryEmails()).toEqual({ sent: 0, failed: 1 });
      expect(connections - before).toBe(1);
      expect((await db.select().from(deliveries)).map(row => row.emailAttempts)).toEqual([4, 4, 4]);
    }
    mode = "ready";
    expect(await flushDeliveryEmails()).toEqual({ sent: 1, failed: 2 });
    expect(accepted).toBe(1);
    expect(unconfirmed).toBe(1);
    const [rejected, uncertain, sent] = await db.select().from(deliveries).orderBy(deliveries.id);
    expect(rejected).toMatchObject({ emailAttempts: 5, emailSentAt: null });
    expect(rejected!.emailError).toContain("No such�mailbox");
    expect(uncertain).toMatchObject({ emailAttempts: 5, emailSentAt: null });
    expect(sent!.emailSentAt).toBeInstanceOf(Date);
    expect(sent!.emailAttempts).toBe(4);
  } finally {
    await new Promise<void>(resolve => smtp.close(() => resolve()));
  }
});
