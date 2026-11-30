import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { checkoutRequestIdentity } from "../../src/lib/checkout-request.ts";
import { queryPasswordFromBytes } from "../../src/lib/query-password.ts";
import { hash } from "@node-rs/argon2";
import { Pool } from "pg";

export async function checkBuyerFlows(browser, base) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const context = await browser.newContext();
  const page = await context.newPage();
  const orderNo = "LS" + randomUUID();
  const email = "browser@example.test";
  const password = "ABCD2345";
  const content = "card-" + randomUUID();
  try {
    const { rows: [order] } = await pool.query(
      `INSERT INTO orders (order_no, email, checkout_key_hash, checkout_fingerprint, query_password_hash, status, total_cents)
       VALUES ($1, $2, $1, $1, $3, 'completed', 100) RETURNING id`,
      [orderNo, email, await hash(password)],
    );
    const { rows: [line] } = await pool.query(
      `INSERT INTO order_items (order_id, product_name, sku_name, sku_code, fulfillment_type, fulfillment_status,
                                unit_price_cents, quantity, line_total_cents)
       VALUES ($1, '查询测试', '卡密', 'browser', 'auto', 'delivered', 100, 1, 100) RETURNING id`, [order.id],
    );
    await pool.query("INSERT INTO deliveries (order_id, order_item_id, content, card_ids) VALUES ($1, $2, $3, '[]')",
      [order.id, line.id, content]);
    await page.goto(base + "/orders/query");
    const noField = page.getByLabel("订单号", { exact: true });
    const emailField = page.getByLabel("下单邮箱");
    const passwordField = page.getByLabel("查单密码", { exact: true });
    await noField.fill(orderNo);
    await emailField.fill(email);
    await passwordField.fill("WRNG2345");
    await page.getByRole("button", { name: "查询", exact: true }).click();
    await page.getByText("订单不存在，或下单邮箱与查单密码不匹配", { exact: true }).waitFor();
    assert.equal(await noField.inputValue(), orderNo);
    assert.equal(await emailField.inputValue(), email);
    for (let i = 0; i < 2; i++) {
      if (i > 0) {
        await noField.fill(orderNo);
        await emailField.fill(email);
      }
      await passwordField.fill(password);
      const response = page.waitForResponse((res) => res.url() === base + "/orders/query" && res.request().method() === "POST");
      await page.getByRole("button", { name: "查询", exact: true }).click();
      const result = await response;
      assert.equal(result.status(), 200);
      assert.ok((await result.text()).includes(content), "两次查询均应取得交付内容");
      assert.ok(!result.request().postDataBuffer().includes(Buffer.from(content)), "先前查到的卡密不应随表单重新上传");
      await page.getByText(content, { exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("#q-password").value === "");
      assert.equal(await noField.inputValue(), "");
      assert.equal(await emailField.inputValue(), "");
    }

    const second = await context.newPage();
    const tabs = [page, second];
    await Promise.all(tabs.map((tab) => tab.goto(base + "/products/demo-service")));
    // 两个页面同时请求加购；第三方持锁期间，双方都须等待。
    await page.evaluate(() => new Promise((acquired) => {
      void navigator.locks.request("liteshop_cart_v3", () => new Promise((release) => {
        window.releaseCartTestLock = release;
        acquired();
      }));
    }));
    try {
      await Promise.all(tabs.map((tab) => tab.getByRole("button", { name: "加入购物车", exact: true }).click()));
      await page.waitForFunction(async () => (await navigator.locks.query()).pending
        .filter(({ name }) => name === "liteshop_cart_v3").length === 2);
    } finally {
      await page.evaluate(() => window.releaseCartTestLock());
    }
    await Promise.all(tabs.map((tab) => tab.getByRole("button", { name: "已加入购物车", exact: true }).waitFor()));
    const cart = await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3")));
    assert.equal(cart.length, 1);
    assert.equal(cart[0].quantity, 2);

    // 用已有订单的回执再次结算，覆盖买家在回包前点击站内导航的窗口。
    const key = randomUUID();
    const sha256 = (s) => createHash("sha256").update(s).digest("hex");
    const signature = sha256(checkoutRequestIdentity(null, email, "", [{
      skuId: cart[0].skuId, quantity: 2, inputValues: { 服务账号: "browser" },
    }]));
    const receiptPassword = queryPasswordFromBytes(createHmac("sha256", process.env.AUTH_SECRET)
      .update(`checkout-v3:${key}:${signature}`).digest());
    await pool.query("UPDATE orders SET checkout_key_hash=$1, checkout_fingerprint=$2, query_password_hash=$4 WHERE id=$3",
      [sha256(key), signature, order.id, await hash(receiptPassword)]);
    const storageKey = "liteshop_pending_checkout:guest:" + sha256(email);
    await page.evaluate(([k, v]) => sessionStorage.setItem(k, v), [storageKey, key]);
    async function checkout() {
      await page.goto(base + "/checkout");
      await page.getByLabel("下单邮箱").fill(email);
      await page.getByLabel("服务账号（必填）").fill("browser");
      await page.getByRole("button", { name: /提交订单/ }).click();
    }
    const received = Promise.withResolvers();
    const release = Promise.withResolvers();
    const deadline = setTimeout(() => received.reject(new Error("等待订单回执超时")), 15000);
    const holdReceipt = async (route) => {
      if (!route.request().postDataBuffer()?.includes(Buffer.from(email))) return route.continue();
      try {
        const response = await route.fetch();
        assert.ok((await response.text()).includes(orderNo));
        received.resolve();
        await release.promise;
        await route.fulfill({ response });
      } catch (error) {
        received.reject(error);
        await route.abort();
      }
    };
    await page.route("**/checkout", holdReceipt);
    try {
      await Promise.all([received.promise, checkout()]);
      await page.getByRole("navigation", { name: "商城导航" }).getByRole("link", { name: "账户" }).click();
    } finally {
      clearTimeout(deadline);
      release.resolve();
    }
    await page.waitForURL(base + "/account");
    await page.unroute("**/checkout", holdReceipt);
    assert.equal(await page.evaluate((k) => sessionStorage.getItem(k), storageKey), key);
    await checkout();
    await page.getByText(orderNo, { exact: true }).waitFor();
    await page.waitForFunction((k) => sessionStorage.getItem(k) === null, storageKey);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3"))), []);
  } finally {
    await context.close();
    try {
      await pool.query("DELETE FROM orders WHERE order_no = $1", [orderNo]);
    } finally {
      await pool.end();
    }
  }
}
