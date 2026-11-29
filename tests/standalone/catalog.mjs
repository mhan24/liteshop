import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { Pool } from "pg";

export async function checkCatalogCheckout(browser, settingsPage, base) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const page = await browser.newPage();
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
    await page.goto(productUrl);
    const add = page.getByRole("button", { name: "加入购物车", exact: true });
    await add.click();
    await page.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    await page.goto(base + "/checkout");
    const email = sku + "@example.test";
    await page.getByLabel("下单邮箱").fill(email);
    const account = page.getByLabel("服务账号（必填）");
    await account.fill("buyer-account");
    await pool.query("UPDATE skus SET input_fields=$1 WHERE code=$2", [JSON.stringify(["地区", "服务账号"]), sku]);
    const submit = page.getByRole("button", { name: /提交订单/ });
    await submit.click();
    const region = page.getByLabel("地区（必填）");
    await region.waitFor({ timeout: 5000 });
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
  } finally {
    await page.close();
    await new Promise((resolve) => gateway.close(resolve));
    await pool.end();
  }
}
