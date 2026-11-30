import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { checkoutRequestIdentity } from "../../src/lib/checkout-request.ts";
import { queryPasswordFromBytes } from "../../src/lib/query-password.ts";
import { hash } from "@node-rs/argon2";
import { Pool } from "pg";

async function holdCartLock(tab) {
  await tab.evaluate(() => new Promise((acquired) => {
    void navigator.locks.request("liteshop_cart_v3", () => new Promise((release) => {
      window.releaseCartTestLock = release;
      acquired();
    }));
  }));
  return () => tab.evaluate(() => window.releaseCartTestLock());
}

export async function checkManualQueue(page, admin) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prefix = "manual-" + randomUUID() + "-";
  try {
    await pool.query(`
      WITH queued AS (
        INSERT INTO orders (order_no, email, checkout_key_hash, checkout_fingerprint, query_password_hash, status, total_cents, paid_at)
        SELECT $1 || i, 'manual@example.test', $1 || i, 'fixture', 'fixture', 'paid', 100,
               TIMESTAMPTZ '2000-01-01' + i * interval '1 second'
        FROM generate_series(1, 51) i RETURNING id
      ) INSERT INTO order_items (order_id, product_name, sku_name, sku_code, fulfillment_type, unit_price_cents, quantity, line_total_cents)
        SELECT id, '人工测试', '服务', 'manual', 'manual', 100, 1, 100 FROM queued`, [prefix]);
    await page.goto(admin + "/workbench?tab=closed");
    const queue = page.locator("#manual");
    const pager = queue.getByRole("navigation", { name: "人工交付分页" });
    assert.equal(await queue.getByText(prefix + "51", { exact: true }).count(), 0);
    await pager.getByRole("link", { name: "下一页" }).click({ timeout: 5000 });
    const card = queue.locator(".desk-case").filter({ hasText: prefix + "51" });
    await card.locator("summary").click();
    await card.getByLabel("交付给买家的内容").fill("人工交付已完成");
    page.once("dialog", (dialog) => dialog.accept());
    await card.getByRole("button", { name: "确认交付" }).click();
    await queue.getByText("本页暂无待交付明细。").waitFor({ timeout: 5000 });
    const { rows } = await pool.query("SELECT status FROM orders WHERE order_no=$1", [prefix + "51"]);
    assert.deepEqual(rows, [{ status: "completed" }]);
    await pager.getByRole("link", { name: "上一页" }).click();
    await queue.getByText(prefix + "1", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("tab"), "closed");
    const { rows: [ticket] } = await pool.query(`
      INSERT INTO support_cases (item_id, reason)
      SELECT i.id, '请核对交付' FROM order_items i JOIN orders o ON o.id=i.order_id
        WHERE o.order_no=$1 RETURNING id`, [prefix + "51"]);
    await page.getByRole("link", { name: "待处理", exact: true }).click();
    const support = page.locator("#support .desk-case").filter({ hasText: prefix + "51" });
    await support.locator("summary").getByText("回复买家").click();
    const draft = support.getByLabel("买家可见的处理说明").filter({ visible: true });
    await draft.fill("已核对交付记录");
    await pool.query("INSERT INTO support_events (case_id, action, actor, message) VALUES ($1,'reply','other','请先核对新记录')", [ticket.id]);
    await page.evaluate(() => window.next.router.refresh());
    await support.getByText("请先核对新记录").waitFor();
    const send = support.getByRole("button", { name: "回复买家" });
    assert.equal(await send.isDisabled(), true, "已编辑回复必须核对新记录才能提交");
    assert.equal(await draft.inputValue(), "已核对交付记录");
    await support.getByRole("button", { name: "已核对最新记录" }).click();
    await send.click();
    await support.getByText("已核对交付记录", { exact: true }).waitFor();
    const messages = await pool.query("SELECT message FROM support_events WHERE case_id=$1 ORDER BY id", [ticket.id]);
    assert.deepEqual(messages.rows.map(row => row.message), ["请先核对新记录", "已核对交付记录"]);
    await pool.query(`WITH recent AS (UPDATE orders SET created_at=clock_timestamp() WHERE order_no=$1 RETURNING id)
      INSERT INTO payments (order_id, channel, provider_ref, amount_cents, anomaly)
      SELECT id,'litepay',$1,100,'late' FROM recent`, [prefix + "51"]);
    await page.goto(admin + "/orders?queue=review");
    const orderRow = page.locator(".desk-order").filter({ hasText: prefix + "51" });
    await orderRow.getByLabel("处理记录").fill("已核实该笔迟到款");
    await orderRow.getByRole("button", { name: "登记核款结果" }).click();
    await orderRow.waitFor({ state: "detached" });
    await page.goto(admin + "/orders");
    await orderRow.locator("summary").first().click();
    await orderRow.getByText(process.env.ADMIN_USER + " · 已核实该笔迟到款").waitFor();
    assert.match(await orderRow.locator("time").last().innerText(), /北京时间/);
  } finally {
    try {
      await pool.query("DELETE FROM orders WHERE order_no LIKE $1", [prefix + "%"]);
    } finally {
      await pool.end();
    }
  }
}

export async function checkBuyerFlows(browser, base) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const context = await browser.newContext({ timezoneId: "Pacific/Honolulu" });
  const page = await context.newPage();
  const orderNo = "LS" + randomUUID();
  const email = "browser-" + randomUUID() + "@example.test";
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

    const reason = "请核实本次浏览器交付";
    await page.getByText("申请售后", { exact: true }).click();
    await page.getByLabel("请再次输入查单密码").fill(password);
    await page.getByLabel("问题说明").fill(reason);
    await page.getByRole("button", { name: "提交售后申请" }).click();
    await page.getByRole("heading", { name: /售后.*处理中/ }).waitFor({ timeout: 5000 });
    await page.getByText(reason, { exact: true }).waitFor();
    assert.equal(await page.getByText("申请售后", { exact: true }).count(), 0);
    const cases = await pool.query("SELECT id FROM support_cases WHERE item_id=$1", [line.id]);
    assert.equal(cases.rowCount, 1);
    await pool.query("UPDATE support_cases SET status='closed' WHERE id=$1", [cases.rows[0].id]);
    await noField.fill(orderNo);
    await emailField.fill(email);
    await passwordField.fill(password);
    await page.getByRole("button", { name: "查询", exact: true }).click();
    await page.getByRole("heading", { name: /售后.*已关闭/ }).waitFor();
    await page.getByText("申请售后", { exact: true }).waitFor();

    const second = await context.newPage();
    const tabs = [page, second];
    await Promise.all(tabs.map((tab) => tab.goto(base + "/products/demo-service")));
    // 两个页面同时请求加购；第三方持锁期间，双方都须等待。
    const unlock = await holdCartLock(page);
    try {
      await Promise.all(tabs.map((tab) => tab.getByRole("button", { name: "加入购物车", exact: true }).click()));
      await page.waitForFunction(async () => (await navigator.locks.query()).pending
        .filter(({ name }) => name === "liteshop_cart_v3").length === 2);
    } finally {
      await unlock();
    }
    await Promise.all(tabs.map((tab) => tab.getByRole("button", { name: "已加入购物车", exact: true }).waitFor()));
    const initialCart = await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3")));
    assert.equal(initialCart.length, 1);
    assert.equal(initialCart[0].quantity, 2);

    await page.goto(base + "/checkout");
    const serviceAccount = page.getByLabel("服务账号（必填）");
    await serviceAccount.fill("旧购物车行的交付账号");
    await second.goto(base + "/cart");
    const lifecycle = await context.newCDPSession(page);
    await lifecycle.send("Debugger.enable");
    const paused = new Promise((resolve) => lifecycle.once("Debugger.paused", resolve));
    const resumeCheckout = lifecycle.send("Runtime.evaluate", { expression: "debugger" });
    try {
      // 后台标签可以在清车和重新加购均已完成后才处理 storage 事件。
      await paused;
      await second.getByRole("button", { name: "移除" }).click();
      await second.waitForFunction(() => JSON.parse(localStorage.getItem("liteshop_cart_v3")).length === 0);
      await second.goto(base + "/products/demo-service");
      await second.getByRole("spinbutton").fill("3");
      await second.getByRole("button", { name: "加入购物车", exact: true }).click();
      await second.getByRole("button", { name: "已加入购物车", exact: true }).waitFor();
    } finally {
      await lifecycle.send("Debugger.resume");
      await resumeCheckout;
      await lifecycle.detach();
    }
    await page.waitForFunction(() => document.querySelector('input[type="number"]').value === "3");
    assert.equal(await serviceAccount.inputValue(), "", "重新加购同一规格时必须重新填写交付资料");
    await page.getByRole("spinbutton").fill("2");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("liteshop_cart_v3"))[0].quantity === 2);
    await second.getByRole("spinbutton").fill("1");
    const cart = await page.evaluate(() => JSON.parse(localStorage.getItem("liteshop_cart_v3")));
    assert.notEqual(cart[0].cartLineId, initialCart[0].cartLineId);

    // 用已有订单的回执再次结算，覆盖买家在回包前点击站内导航的窗口。
    const key = randomUUID();
    const sha256 = (s) => createHash("sha256").update(s).digest("hex");
    const signature = sha256(checkoutRequestIdentity(null, email, "", [{
      skuId: cart[0].skuId, cartLineId: cart[0].cartLineId, quantity: 2, inputValues: { 服务账号: "browser" },
    }]));
    const receiptPassword = queryPasswordFromBytes(createHmac("sha256", process.env.AUTH_SECRET)
      .update(`checkout-v3:${key}:${signature}`).digest());
    await pool.query("UPDATE orders SET checkout_key_hash=$1, checkout_fingerprint=$2, query_password_hash=$4 WHERE id=$3",
      [sha256(key), signature, order.id, await hash(receiptPassword)]);
    const storageKey = "liteshop_pending_checkout:guest:" + sha256(email);
    await page.evaluate(([k, v]) => sessionStorage.setItem(k, v), [storageKey, key]);
    async function checkout(tab = page) {
      await tab.goto(base + "/checkout");
      await tab.getByLabel("下单邮箱").fill(email);
      await tab.getByLabel("服务账号（必填）").fill("browser");
      await tab.getByRole("button", { name: /提交订单/ }).click();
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
    // 新标签页从打开它的页面复制待取回凭据，两个页面都会展示同一订单。
    const [copy] = await Promise.all([page.waitForEvent("popup"),
      page.evaluate((url) => { window.open(url, "_blank"); }, base + "/checkout")]);
    await copy.waitForURL(base + "/checkout");
    assert.equal(await copy.evaluate((slot) => sessionStorage.getItem(slot), storageKey), key);
    const unlockReceipts = await holdCartLock(second);
    try {
      await second.getByRole("button", { name: "已加入购物车", exact: true }).click();
      await Promise.all([page, copy].map((tab) => checkout(tab)));
      await Promise.all([page, copy].map((tab) => tab.getByText(orderNo, { exact: true }).waitFor()));
      await second.waitForFunction(async () => (await navigator.locks.query()).pending
        .filter(({ name }) => name === "liteshop_cart_v3").length === 3);
    } finally {
      await unlockReceipts();
    }
    await Promise.all([page, copy].map((tab) =>
      tab.waitForFunction((k) => sessionStorage.getItem(k) === null, storageKey)));
    const remaining = await page.evaluate(() => localStorage.getItem("liteshop_cart_v3"));
    assert.deepEqual(JSON.parse(remaining).map((row) => row.quantity), [1], "同一订单仅扣除一次，保留另一页的加购");
    assert.ok(!remaining.includes(key) && !remaining.includes(orderNo));
    await copy.close();

    const accountPassword = "browser-member-password";
    await pool.query("INSERT INTO buyers (email, password_hash) VALUES ($1,$2)", [email, await hash(accountPassword)]);
    const created = new Date("2026-05-04T23:45:00.000Z");
    await pool.query("UPDATE orders SET created_at=$2 WHERE order_no=$1", [orderNo, created]);
    await page.goto(base + "/account?mode=register");
    await page.locator("#account-email").fill(email);
    await page.getByLabel("邮件中的验证码").fill("000000000000");
    await page.getByLabel("新密码（至少 12 个字符）").fill(accountPassword);
    await page.getByRole("button", { name: "注册账户" }).click();
    const invalidCode = page.getByText("验证码无效、已过期，或账户状态与操作不符。");
    await invalidCode.waitFor();
    await page.getByRole("link", { name: "忘记密码" }).click();
    await page.getByRole("heading", { name: "重置密码" }).waitFor();
    assert.equal(await invalidCode.count(), 0, "另一项账户操作不应继承注册失败的提示");
    assert.equal(await page.getByLabel("邮件中的验证码").inputValue(), "");
    assert.equal(await page.getByLabel("新密码（至少 12 个字符）").inputValue(), "");
    await page.getByRole("link", { name: "返回登录" }).click();
    await page.getByRole("heading", { name: "登录账户" }).waitFor();
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(accountPassword);
    await page.getByRole("button", { name: "登录账户" }).click();
    await page.getByLabel("订单号", { exact: true }).fill(orderNo);
    await page.getByLabel("查单密码", { exact: true }).fill(receiptPassword);
    await page.getByRole("button", { name: "认领订单" }).click();
    await page.getByText("订单已添加到我的订单。").waitFor();

    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const html = await (await page.goto(base + "/account/orders/" + orderNo)).text();
    await page.getByRole("button", { name: "复制交付内容" }).click();
    await page.getByRole("button", { name: /已复制|复制失败/ }).waitFor();
    assert.deepEqual(errors, [], "外地买家打开会员订单详情时应能正常接管服务器渲染的页面");
    const time = page.getByText("下单时间", { exact: true }).locator("..").locator("time");
    assert.equal(await time.getAttribute("datetime"), created.toISOString());
    const value = await time.innerText();
    assert.ok(html.includes(value), "首次渲染与浏览器应展示同一商店时间");
    assert.equal(value, "2026/5/5 07:45:00（北京时间）");
    const closedNo = orderNo + "-closed";
    await pool.query(`WITH closed AS (
      INSERT INTO orders (order_no, email, checkout_key_hash, checkout_fingerprint, query_password_hash, status, total_cents)
      VALUES ($1, $2, $1, $1, $3, 'pending', 100) RETURNING id
    ) INSERT INTO order_items (order_id, product_name, sku_name, sku_code, fulfillment_type, unit_price_cents, quantity, line_total_cents)
      SELECT id, '未付款商品', '卡密', 'browser', 'auto', 100, 1, 100 FROM closed`, [closedNo, email, await hash(password)]);
    await page.goto(base + "/orders/query");
    await noField.fill(closedNo);
    await emailField.fill(email);
    await passwordField.fill(password);
    await page.getByRole("button", { name: "查询", exact: true }).click();
    const statusLink = page.getByRole("link", { name: "查看付款状态或取消订单" });
    await statusLink.click();
    await page.getByText("遇到支付问题或取消订单").waitFor();
    assert.equal(new URL(page.url()).pathname, "/pay/" + closedNo);
    await pool.query(`INSERT INTO order_owners (order_id, buyer_id)
      SELECT o.id, b.id FROM orders o JOIN buyers b ON b.email=o.email WHERE o.order_no=$1`, [closedNo]);
    await page.goto(base + "/account/orders/" + closedNo);
    assert.equal(await statusLink.getAttribute("href"), "/pay/" + closedNo);
    await pool.query("UPDATE orders SET status='closed' WHERE order_no=$1", [closedNo]);
    await page.reload();
    await page.getByText("已关闭", { exact: true }).waitFor();
    assert.ok((await page.getByText("自动发卡 · 已取消", { exact: true }).count()) > 0);
  } finally {
    await context.close();
    try {
      await pool.query("DELETE FROM orders WHERE order_no IN ($1, $2)", [orderNo, orderNo + "-closed"]);
      await pool.query("DELETE FROM buyers WHERE email = $1", [email]);
    } finally {
      await pool.end();
    }
  }
}
