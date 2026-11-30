import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { checkCatalogCheckout } from "./catalog.mjs";
import { checkBuyerFlows, checkManualQueue } from "./buyer.mjs";

const base = `http://127.0.0.1:${process.env.PORT}`;
const admin = `${base}${process.env.ADMIN_PATH}`;
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cart = await page.goto(`${base}/cart`);
  assert.match(cart.headers()["cache-control"] ?? "", /no-store/, "购物车应由当前店铺配置渲染");
  await page.goto(`${admin}/login`);
  await page.locator('[name="username"]').fill(process.env.ADMIN_USER);
  await page.locator('[name="password"]').fill(process.env.ADMIN_PASSWORD);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL(admin);
  await checkManualQueue(page, admin);

  const productTab = await context.newPage();
  await productTab.goto(`${admin}/products`);
  const product = productTab.locator("details.desk-product").filter({ hasText: "demo-card-basic" });
  await product.locator("summary").first().click();
  await page.goto(`${admin}/cards`);
  const batch = page.locator('form').filter({ has: page.locator('[name="content"]') });
  const content = batch.locator('[name="content"]');
  const codes = Array.from({ length: 101 }, () => randomUUID());
  const lines = codes.join("\n");
  await batch.locator('[name="label"]').fill("  ");
  await content.fill(lines);
  await batch.getByRole("button").click();
  await batch.getByText("请选择规格、填写批次名称，并粘贴卡密（每行一条）").waitFor();
  assert.equal(await content.inputValue(), lines, "失败后保留整批卡密");
  await batch.locator('[name="label"]').fill("回归批次");
  await batch.getByRole("button").click();
  await batch.getByText(/已导入 101 条/).waitFor();
  assert.equal(await content.inputValue(), "", "成功后清空已导入的卡密");
  productTab.once("dialog", dialog => dialog.accept());
  await Promise.all([
    productTab.waitForResponse(response => response.request().method() === "POST" && response.url() === admin + "/products"),
    product.getByRole("button", { name: "删除商品" }).click(),
  ]);
  await page.reload();
  assert.equal(await page.locator("#keys").getByText(codes.at(-1), { exact: true }).count(), 1, "旧确认必须保留新入库的卡");
  await product.getByText(/已变更.*刷新/).waitFor({ timeout: 5000 });
  await productTab.close();
  const keys = page.locator("#keys");
  assert.equal(await keys.getByText(codes[0], { exact: true }).count(), 0);
  await keys.getByRole("link", { name: "下一页" }).click({ timeout: 5000 });
  const oldCard = keys.getByRole("listitem").filter({ hasText: codes[0] });
  await oldCard.waitFor();
  assert.equal(await keys.getByText(codes[1], { exact: true }).count(), 0);
  page.once("dialog", dialog => dialog.accept());
  await oldCard.getByRole("button", { name: "删除" }).click();
  await oldCard.waitFor({ state: "detached" });
  await keys.getByRole("link", { name: "上一页" }).click();
  await keys.getByText(codes.at(-1), { exact: true }).waitFor();
  assert.equal(await keys.getByText(codes[0], { exact: true }).count(), 0);

  await page.goto(`${admin}/settings`);
  const otherTab = await context.newPage();
  await otherTab.goto(`${admin}/settings`);
  const oldSmtp = otherTab.locator("form").filter({ has: otherTab.locator('[name="smtpHost"]') });
  await oldSmtp.locator('[name="smtpPort"]').fill("2525");
  const smtp = page.locator("form").filter({ has: page.locator('[name="smtpHost"]') });
  const host = smtp.locator('[name="smtpHost"]');
  await host.fill("mail.example.test");
  await smtp.locator('[name="smtpPass"]').fill("test-mail-password");
  await smtp.getByRole("button").click();
  await smtp.getByText("邮件设置已保存").waitFor();
  assert.equal(await host.inputValue(), "mail.example.test");
  assert.equal(await smtp.locator('[name="smtpPass"]').inputValue(), "");
  assert.match(await smtp.locator('[name="smtpPass"]').getAttribute("placeholder"), /已保存/);
  await oldSmtp.getByRole("button").click();
  await oldSmtp.getByText("这组设置已更新，请刷新页面核对后再保存。").waitFor({ timeout: 5000 });
  assert.equal(await oldSmtp.locator('[name="smtpPort"]').inputValue(), "2525");
  await otherTab.reload();
  assert.equal(await oldSmtp.locator('[name="smtpHost"]').inputValue(), "mail.example.test");
  await otherTab.close();

  await page.goto(`${base}/account`);
  const login = page.locator('form').filter({ has: page.locator('[name="password"]') });
  await login.locator('[name="email"]').fill("absent@example.test");
  await login.locator('[name="password"]').fill("test-password");
  await login.getByRole("button").click();
  await login.getByText("邮箱或密码有误。").waitFor();
  assert.equal(await login.locator('[name="email"]').inputValue(), "absent@example.test");
  await checkBuyerFlows(browser, base);
  await page.goto(`${admin}/settings`);
  await checkCatalogCheckout(browser, page, base);
  const verification = page.locator("form").filter({ has: page.locator('[name="tsSiteKey"]') });
  await verification.locator('[name="tsEnabled"]').check();
  await verification.locator('[name="tsSiteKey"]').fill("local-test-key");
  await verification.locator('[name="tsSecretKey"]').fill("local-test-secret");
  await verification.getByRole("button").click();
  await verification.getByText("人机验证设置已保存").waitFor();

  const query = await context.newPage();
  await query.clock.install();
  const loader = 'script[src*="challenges.cloudflare.com/turnstile/"]';
  let attempts = 0;
  await query.route("https://challenges.cloudflare.com/turnstile/**", route => ++attempts === 1
    ? route.abort()
    : route.fulfill({ contentType: "text/javascript", body: `window.turnstile = {
        render(el, options) { window.challenge = options; return 'widget'; }, remove() {}
      };` }));
  await query.goto(base + "/orders/query");
  await query.getByText(/无法连接人机验证服务/).waitFor();
  await query.getByRole("button", { name: "重试" }).click();
  await query.waitForFunction(() => !!window.challenge);
  assert.equal(await query.locator(loader).count(), 1, "重试后清理失败的脚本节点");
  await query.evaluate(() => window.challenge.callback("local-token"));
  const token = query.locator('[name="cfToken"]');
  assert.equal(await token.inputValue(), "local-token");
  await query.evaluate(() => { window.previousChallenge = window.challenge; });
  const version = verification.locator('[name="editVersion"]');
  const originalVersion = await version.inputValue();
  await verification.locator('[name="tsSiteKey"]').fill("rotated-test-key");
  await verification.locator('[name="tsSecretKey"]').fill("rotated-test-secret");
  await verification.getByRole("button").click();
  await verification.locator(`[name="editVersion"]:not([value="${originalVersion}"])`).waitFor({ state: "attached" });
  await query.evaluate(() => window.next.router.refresh());
  await query.waitForFunction(() => window.challenge.sitekey === "rotated-test-key");
  assert.equal(await token.inputValue(), "", "更换站点密钥应清空旧凭据");
  await query.getByText("人机验证加载中…").waitFor();
  await query.evaluate(() => window.previousChallenge.callback("obsolete-token"));
  assert.equal(await token.inputValue(), "");
  await query.evaluate(() => window.challenge.callback("rotated-token"));
  assert.equal(await token.inputValue(), "rotated-token");
  await query.evaluate(() => window.challenge["expired-callback"]());
  await query.getByText("人机验证加载中…").waitFor();
  await query.clock.fastForward(16_000);
  await query.getByText(/人机验证超时无响应/).waitFor();
  await query.evaluate(() => window.challenge.callback("late-token"));
  assert.equal(await token.inputValue(), "", "失败实例的迟到回调不能恢复旧 token");
  await context.close();
} finally {
  await browser.close();
}
