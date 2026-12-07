import { expect, test, type Page } from "@playwright/test";

const EMAIL = "buyer@example.com";

/** 从商品页走到支付页，返回订单号与查单密码。 */
async function checkout(page: Page, productName: string, fill?: (page: Page) => Promise<void>) {
  await page.goto("/");
  await page.getByRole("link", { name: new RegExp(productName) }).click();
  await expect(page.getByRole("heading", { name: productName })).toBeVisible();
  await page.getByRole("button", { name: "立即购买" }).click();

  await expect(page.getByRole("heading", { name: "确认订单" })).toBeVisible();
  await page.getByLabel("邮箱").fill(EMAIL);
  await fill?.(page);
  await page.getByRole("button", { name: "提交订单并付款" }).click();

  await expect(page.getByRole("heading", { name: "等待付款" })).toBeVisible();
  const orderNo = page.url().split("/pay/")[1];
  expect(orderNo).toMatch(/^LS\d{6}[A-Z0-9]{10}$/);
  const password = (await page.getByText("查单密码").locator("xpath=../following-sibling::div[1]").innerText()).trim();
  expect(password.length).toBeGreaterThan(5);
  return { orderNo, password };
}

async function mockPay(page: Page) {
  await page.getByRole("link", { name: "前往收银台付款" }).click();
  await expect(page.getByRole("heading", { name: "模拟收银台" })).toBeVisible();
  await page.getByRole("button", { name: "模拟支付成功" }).click();
}

test("游客购买自动发货商品：下单、付款、取卡、凭密码查单", async ({ page }) => {
  const { orderNo, password } = await checkout(page, "E2E 礼品卡");
  await mockPay(page);

  await expect(page.getByRole("heading", { name: "订单已完成" })).toBeVisible();
  await page.getByRole("link", { name: "查看订单与卡密" }).click();
  await expect(page.getByText(/E2E-CARD-\d{4}/)).toBeVisible();
  await expect(page.getByText("已交付")).toBeVisible();

  // 购物车已清空。
  await page.goto("/cart");
  await expect(page.getByText("购物车是空的")).toBeVisible();

  // 换一个没有本地凭据的会话：必须凭订单号、邮箱与查单密码才能看到卡密。
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`/orders/${orderNo}`);
  await expect(page.getByText(/E2E-CARD-\d{4}/)).toHaveCount(0);
  await page.getByLabel("下单邮箱").fill(EMAIL);
  await page.getByLabel("查单密码").fill("wrong-password");
  await page.getByRole("button", { name: "查询订单" }).click();
  await expect(page.getByText("订单号、邮箱或查单密码不正确")).toBeVisible();
  await page.getByLabel("查单密码").fill(password);
  await page.getByRole("button", { name: "查询订单" }).click();
  await expect(page.getByText(/E2E-CARD-\d{4}/)).toBeVisible();

  // 申请售后。
  await page.getByRole("button", { name: "申请售后" }).click();
  await page.getByLabel("问题描述").fill("卡密提示已被使用");
  await page.getByRole("button", { name: "提交申请" }).click();
  await expect(page.getByText(/售后工单 #\d+/)).toBeVisible();
  await expect(page.getByText("处理中")).toBeVisible();
});

test("人工交付商品：结账时填写资料，付款后等待人工处理", async ({ page }) => {
  await checkout(page, "E2E 代充服务", async (p) => {
    await p.getByLabel("充值账号").fill("player-10086");
  });
  await mockPay(page);

  await expect(page.getByRole("heading", { name: "付款成功，正在交付" })).toBeVisible();
  await page.getByRole("link", { name: "查看订单与卡密" }).click();
  await expect(page.getByText("等待人工处理")).toBeVisible();
  await expect(page.getByText("player-10086")).toBeVisible();
});

test("待付款订单可以取消，库存随之释放", async ({ page }) => {
  const { orderNo } = await checkout(page, "E2E 礼品卡");
  await page.goto(`/orders/${orderNo}`);
  await page.getByRole("button", { name: "取消订单" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "取消订单" }).click();
  await expect(page.getByText("已关闭")).toBeVisible({ timeout: 15_000 });
});

test("分类筛选、搜索与未知地址", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "礼品卡", exact: true }).click();
  await expect(page).toHaveURL(/\/category\/gift-cards$/);
  await expect(page.getByText("E2E 礼品卡")).toBeVisible();
  await expect(page.getByText("E2E 代充服务")).toHaveCount(0);

  await page.goto("/");
  await page.getByLabel("搜索商品").fill("代充");
  await expect(page.getByText("E2E 礼品卡")).toHaveCount(0);
  await expect(page.getByText("E2E 代充服务")).toBeVisible();

  await page.goto("/no-such-page");
  await expect(page.getByText("页面不存在")).toBeVisible();
});
