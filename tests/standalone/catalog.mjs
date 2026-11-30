import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { Pool } from "pg";
import { hashQueryPassword } from "../../src/lib/query-password.ts";

function ticketSlot(email) {
  return "liteshop_pending_checkout:guest:" + createHash("sha256").update(email).digest("hex");
}

export async function checkCatalogCheckout(browser, settingsPage, base) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const context = await browser.newContext({ timezoneId: "Pacific/Honolulu" });
  const page = await context.newPage();
  const gateway = createServer(async (request, response) => {
    const { order_id: orderNo, amount } = await json(request);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      status_code: 200,
      data: {
        order_id: orderNo, trade_id: orderNo, amount, status: 1, expiration_time: 600,
        payment_url: "https://cashier.example.test/pay/" + orderNo,
      },
    }));
  });
  try {
    await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const config = settingsPage.locator("form").filter({ has: settingsPage.locator('[name="litepayApiBase"]') });
    await config.locator('[name="litepayApiBase"]').fill("http://127.0.0.1:" + gateway.address().port);
    await config.locator('[name="litepayToken"]').fill("browser-test-token");
    await config.locator('[name="litepayEnabled"]').check();
    await config.getByRole("button").click();
    await config.getByText("支付网关配置已保存并启用").waitFor();

    const sku = "browser-" + randomUUID();
    const { rows: [product] } = await pool.query("INSERT INTO products(name, slug) VALUES ('测试服务',$1) RETURNING id", [sku]);
    await pool.query(
      "INSERT INTO skus(product_id, code, name, price_cents, fulfillment_type, manual_stock, input_fields) VALUES ($1,$2,'服务',100,'manual',1,$3)",
      [product.id, sku, JSON.stringify(["服务账号"])],
    );
    const productUrl = base + "/products/" + sku;
    const extraCode = sku + "-extra";
    await pool.query("INSERT INTO skus(product_id, code, name, price_cents, fulfillment_type, manual_stock) VALUES ($1,$2,'加购规格',200,'manual',8)", [product.id, extraCode]);
    await page.goto(productUrl);
    const add = page.getByRole("button", { name: "加入购物车", exact: true });
    const quantity = page.getByRole("spinbutton", { name: "购买数量" });
    await page.getByRole("radio", { name: /加购规格/ }).check();
    await quantity.fill("8");
    await pool.query("UPDATE skus SET manual_stock=2 WHERE code=$1", [extraCode]);
    await page.evaluate(() => window.next.router.refresh());
    await page.waitForFunction(() => document.querySelector('[aria-label="购买数量"]')?.max === "2");
    assert.equal(await quantity.inputValue(), "2", "库存减少后，加购数量应与新的上限一致");
    await add.click();
    await page.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "已加入购物车", exact: true }).isDisabled(), true);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3"))[0].quantity), 2);
    await pool.query("UPDATE skus SET status='off' WHERE code=$1", [extraCode]);
    await page.evaluate(() => window.next.router.refresh());
    await page.getByRole("radio", { name: /加购规格/ }).waitFor({ state: "detached" });
    assert.ok(await page.getByRole("radio").isChecked(), "原规格下架后应选中仍在售的规格");
    assert.equal(await quantity.inputValue(), "1");
    await page.goto(base + "/cart");
    page.once("dialog", dialog => dialog.dismiss());
    await page.getByRole("button", { name: "清空购物车" }).click();
    assert.equal(await page.getByRole("spinbutton").inputValue(), "2", "取消清空应保留购物车");
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "清空购物车" }).click();
    await page.getByRole("heading", { name: "购物车为空" }).waitFor();
    await page.goto(productUrl);
    await add.click();
    await page.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    const email = sku + "@example.test";
    await page.evaluate((slot) => sessionStorage.setItem(slot, "incomplete"), ticketSlot(email));
    const savedCart = await page.evaluate(() => {
      const saved = localStorage.getItem("liteshop_cart_v3");
      const [item] = JSON.parse(saved);
      const extra = Array.from({ length: 20 }, (_, i) => ({ ...item, skuId: 100000 + i, cartLineId: undefined }));
      localStorage.setItem("liteshop_cart_v3", JSON.stringify([item, ...extra]));
      return saved;
    });
    await page.goto(base + "/checkout");
    assert.ok(await page.getByRole("button", { name: "请减少规格后提交" }).isDisabled());
    assert.equal(await page.getByText(/当前可售 0 件/).count(), 0, "超出单笔限制时不能把在售规格标成零库存");
    await page.evaluate(saved => {
      const [line] = JSON.parse(saved);
      const extra = { ...line, skuId: 100000, cartLineId: undefined, skuName: "待移除", inputFields: [] };
      localStorage.setItem("liteshop_cart_v3", JSON.stringify([line, extra]));
    }, savedCart);
    await page.reload();
    await page.getByLabel("下单邮箱").fill(email);
    const account = page.getByLabel("服务账号（必填）");
    await account.fill("buyer-account");
    const extraLine = page.getByRole("listitem").filter({ hasText: "待移除" }).filter({ has: page.getByRole("button", { name: "移除" }) });
    await extraLine.getByRole("button", { name: "移除" }).click();
    await extraLine.waitFor({ state: "detached" });
    await page.getByRole("button", { name: /提交订单/ }).waitFor();
    assert.equal(await account.inputValue(), "buyer-account", "移除其他规格后保留当前行的交付资料");
    await page.evaluate(() => Object.defineProperty(window.crypto, "subtle", { configurable: true, value: undefined }));
    await page.getByRole("button", { name: /提交订单/ }).click();
    await page.getByRole("alert").filter({ hasText: "HTTPS" }).waitFor({ timeout: 5000 });
    assert.equal(await account.inputValue(), "buyer-account");
    await page.evaluate(() => Reflect.deleteProperty(window.crypto, "subtle"));
    assert.equal(await page.getByRole("button", { name: "取回订单回执", exact: true }).count(), 0);
    await pool.query("UPDATE skus SET input_fields=$1 WHERE code=$2", [JSON.stringify(["地区", "服务账号"]), sku]);
    const submit = page.getByRole("button", { name: /提交订单/ });
    await submit.click();
    const region = page.getByLabel("地区（必填）");
    await region.waitFor({ timeout: 5000 });
    await page.waitForFunction((slot) => sessionStorage.getItem(slot) === null, ticketSlot(email), { timeout: 5000 });
    assert.equal(await page.getByRole("button", { name: "取回订单回执", exact: true }).count(), 0);
    assert.equal(await account.inputValue(), "buyer-account");
    await region.fill("上海");
    await submit.click();
    await page.getByRole("link", { name: /前往收银台/ }).waitFor();
    const { rows } = await pool.query(
      "SELECT i.input_values FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.email=$1", [email],
    );
    assert.deepEqual(rows, [{ input_values: { 服务账号: "buyer-account", 地区: "上海" } }]);

    await page.goto(productUrl);
    assert.ok(await page.getByRole("button", { name: "暂时缺货" }).isDisabled());
    const stock = () => page.locator('script[type="application/ld+json"]').evaluate((el) => JSON.parse(el.textContent).offers[0].availability);
    assert.equal(await stock(), "https://schema.org/OutOfStock");
    await pool.query("UPDATE skus SET manual_stock=1 WHERE code=$1", [sku]);
    await page.reload();
    assert.ok(await add.isEnabled());
    assert.equal(await stock(), "https://schema.org/InStock");

    // 第二单已被网关受理，浏览器在收到回执前断线，随后另一页清空了购物车。
    await add.click();
    await page.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    await page.goto(base + "/checkout");
    const retryEmail = "retry-" + email;
    await page.getByLabel("下单邮箱").fill(retryEmail);
    await account.fill("second-account");
    await region.fill("杭州");
    await page.route("**/checkout", async (route) => {
      if (!route.request().postDataBuffer()?.includes(Buffer.from(retryEmail))) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort();
    });
    await submit.click();
    await page.getByRole("alert").filter({ hasText: "未收到结算回执" }).waitFor();
    await page.unroute("**/checkout");
    const slot = ticketSlot(retryEmail);
    const key = await page.evaluate((slot) => sessionStorage.getItem(slot), slot);
    assert.match(key, /^[a-f0-9-]{36}$/);
    await page.goto(base + "/cart");
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "清空购物车" }).click();
    await pool.query("UPDATE skus SET input_fields='[]', manual_stock=2 WHERE code=$1", [sku]);
    await page.getByRole("link", { name: "取回上次订单回执" }).click({ timeout: 5000 });
    await page.getByLabel("下单邮箱").fill(retryEmail, { timeout: 5000 });
    const other = await context.newPage();
    try {
      await other.goto(productUrl);
      await other.getByRole("button", { name: "加入购物车", exact: true }).click();
      await other.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    } finally {
      await other.close();
    }
    await submit.click();
    await page.getByRole("alert").filter({ hasText: "上次提交的订单已存在" }).waitFor();
    await page.getByRole("button", { name: "取回订单回执", exact: true }).click();
    const { rows: retryOrders } = await pool.query("SELECT order_no FROM orders WHERE email=$1", [retryEmail]);
    assert.equal(retryOrders.length, 1);
    const originalNo = retryOrders[0].order_no;
    await page.getByText(originalNo, { exact: true }).waitFor();
    await page.waitForFunction((slot) => sessionStorage.getItem(slot) === null, slot, { timeout: 5000 });
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3"))[0].quantity), 1);
    const password = page.getByText(/^[2-9A-Z]{8}$/);
    const originalPassword = await password.innerText();

    // 模拟另一份已保存的同一张回执票据，以及签发旧单之后轮换的密钥。
    const afterRotation = originalPassword === "23456789" ? "34567892" : "23456789";
    await pool.query("UPDATE orders SET query_password_hash=$1 WHERE order_no=$2", [await hashQueryPassword(afterRotation), originalNo]);
    await page.goto(base + "/cart");
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "清空购物车" }).click();
    await page.getByRole("heading", { name: "购物车为空" }).waitFor();
    await page.evaluate(([slot, key]) => sessionStorage.setItem(slot, key), [slot, key]);
    await page.reload();
    await page.getByRole("link", { name: "取回上次订单回执" }).click();
    await page.getByLabel("下单邮箱").fill(retryEmail);
    await page.getByRole("button", { name: "取回订单回执", exact: true }).click();
    await page.getByText(originalNo, { exact: true }).waitFor();
    await page.getByText(/原查单密码无法恢复/).waitFor();
    assert.equal(await password.count(), 0);
    assert.equal(await page.getByRole("button", { name: "复制订单号和查单密码" }).count(), 0);
    await page.waitForFunction((slot) => sessionStorage.getItem(slot) === null, slot, { timeout: 5000 });
    const ordersByEmail = () => pool.query("SELECT order_no FROM orders WHERE email=$1 ORDER BY created_at", [retryEmail]);
    assert.deepEqual((await ordersByEmail()).rows, [{ order_no: originalNo }]);

    await page.goto(productUrl);
    await add.click();
    await page.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    await page.goto(base + "/checkout");
    await page.getByLabel("下单邮箱").fill(retryEmail);
    const accepted = Promise.withResolvers();
    const deliverReceipt = Promise.withResolvers();
    const deadline = setTimeout(() => accepted.reject(new Error("等待新订单回执超时")), 15000);
    await page.route("**/checkout", async (route) => {
      if (!route.request().postDataBuffer()?.includes(Buffer.from(retryEmail))) return route.continue();
      const response = await route.fetch();
      accepted.resolve();
      await deliverReceipt.promise;
      await route.fulfill({ response });
    });
    const shopping = await context.newPage();
    try {
      await Promise.all([submit.click(), accepted.promise]);
      await shopping.goto(base + "/cart");
      shopping.once("dialog", dialog => dialog.accept());
      await shopping.getByRole("button", { name: "清空购物车" }).click();
      await shopping.getByRole("heading", { name: "购物车为空" }).waitFor();
      await shopping.goto(productUrl);
      await shopping.getByRole("button", { name: "加入购物车", exact: true }).click();
      await shopping.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    } finally {
      clearTimeout(deadline);
      deliverReceipt.resolve();
      await shopping.close();
    }
    await page.getByRole("link", { name: /前往收银台/ }).waitFor();
    await page.waitForFunction((slot) => sessionStorage.getItem(slot) === null, slot, { timeout: 5000 });
    await page.unroute("**/checkout");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3"))[0]?.quantity), 1,
      "收到旧购物车的订单回执后，另一页重新加入的同款仍在");
    const { rows: laterOrders } = await ordersByEmail();
    assert.equal(laterOrders.length, 2);
    assert.notEqual(laterOrders[1].order_no, originalNo);
    await page.getByText(laterOrders[1].order_no, { exact: true }).waitFor();

    const expiresAt = new Date("2099-12-31T18:12:34.000Z");
    await pool.query("UPDATE orders SET expires_at=$2 WHERE order_no=$1", [originalNo, expiresAt]);
    await page.goto(base + "/pay/" + originalNo);
    const cutoff = page.getByText("付款截止", { exact: true }).locator("..").locator("dd");
    assert.equal(await cutoff.innerText(), "2100/1/1 02:12:34（北京时间）");
    assert.equal(await cutoff.locator("time").getAttribute("datetime"), expiresAt.toISOString());
    await page.getByText("遇到支付问题或取消订单").click();
    for (const id of ["pay", "cancel"]) {
      assert.equal(await page.locator("#" + id + "-password").getAttribute("type"), "password");
    }
    await page.locator("#pay-email").fill(retryEmail);
    await page.locator("#pay-password").fill("BAD23456");
    await page.getByRole("button", { name: "获取付款链接" }).click();
    await page.getByText("订单不存在，或下单邮箱与查单密码不匹配", { exact: true }).waitFor();
    assert.equal(await page.locator("#pay-email").inputValue(), retryEmail);
  } finally {
    await context.close();
    await new Promise((resolve) => gateway.close(resolve));
    await pool.end();
  }
}
