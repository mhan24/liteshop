import { expect, test, type Page } from "@playwright/test";
import { E2E_ADMIN, E2E_ADMIN_PATH } from "./playwright.config";

// 依赖 01-shop.spec.ts 留下的数据：一笔待人工交付的订单和一张未结售后工单。

async function login(page: Page, username = E2E_ADMIN.username, password = E2E_ADMIN.password) {
  await page.goto(E2E_ADMIN_PATH);
  await page.getByLabel("用户名").fill(username);
  await page.getByLabel("密码").fill(password);
  await page.getByRole("button", { name: "登录" }).click();
}

test("登录：错误密码被拒绝，正确密码进入概览", async ({ page }) => {
  await login(page, E2E_ADMIN.username, "wrong-password-wrong");
  await expect(page.getByRole("alert")).toBeVisible();

  await page.getByLabel("密码").fill(E2E_ADMIN.password);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("heading", { name: "经营概览" })).toBeVisible();
  await expect(page.getByText("24 小时成交单数")).toBeVisible();

  // 刷新后会话仍在，且深链接可以直接打开。
  await page.goto(`${E2E_ADMIN_PATH}/orders?status=completed`);
  await expect(page.getByRole("heading", { name: "订单管理" })).toBeVisible();
  await expect(page.getByText("E2E 礼品卡 × 1").first()).toBeVisible();
});

test("商品：新建商品、添加规格、导入卡密后在商城可见", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: "商品管理" }).click();
  await page.getByRole("button", { name: "新建商品" }).click();
  await page.getByLabel("商品名称").fill("后台新建商品");
  await page.getByLabel("地址标识").fill("admin-made");
  await page.getByRole("button", { name: "保存" }).click();

  await expect(page.getByRole("heading", { name: "后台新建商品" })).toBeVisible();
  await page.getByRole("button", { name: "添加规格" }).click();
  await page.getByLabel("规格名称").fill("单月");
  await page.getByLabel("规格编码").fill("ADMIN-MADE-1");
  await page.getByLabel("价格（USD）").fill("4.5");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("ADMIN-MADE-1")).toBeVisible();
  await expect(page.getByText("$4.50")).toBeVisible();

  await page.getByRole("button", { name: "导入卡密" }).click();
  await page.getByLabel("批次名称").fill("e2e 批次");
  await page.getByRole("textbox", { name: /^卡密/ }).fill("AAA-1\nAAA-2\nAAA-2\n");
  await page.getByRole("button", { name: "导入 3 张" }).click();
  await expect(page.getByText("成功导入 2 张，输入中重复 1 张已跳过")).toBeVisible();
  await page.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("row", { name: /单月/ }).getByText("2", { exact: true })).toBeVisible();

  await page.goto("/products/admin-made");
  await expect(page.getByRole("heading", { name: "后台新建商品" })).toBeVisible();
  await expect(page.getByText("库存 2 件")).toBeVisible();
});

test("工作台：人工交付后订单完成；售后回复并结案", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: "待办工作台" }).click();
  await expect(page.getByText("player-10086")).toBeVisible();
  await page.getByRole("button", { name: "填写交付内容" }).first().click();
  await page.getByLabel("交付内容").fill("已充值到账，流水 TOPUP-1");
  await page.getByRole("button", { name: "确认交付" }).click();
  await expect(page.getByText("player-10086")).toHaveCount(0);

  await page.getByRole("tab", { name: "售后工单" }).click();
  await expect(page.getByText("卡密提示已被使用")).toBeVisible();
  await page.getByRole("button", { name: "回复买家" }).click();
  await page.getByLabel("给买家的说明").fill("已为你核实，稍后补发。");
  await page.getByRole("dialog").getByRole("button", { name: "回复买家" }).click();
  await expect(page.getByText("已为你核实，稍后补发。")).toBeVisible();

  await page.getByRole("button", { name: "结案", exact: true }).click();
  await page.getByLabel("处理结论").fill("已补发新卡密");
  await page.getByRole("dialog").getByRole("button", { name: "结案", exact: true }).click();
  await expect(page.getByText("没有待处理的售后")).toBeVisible();

  // 人工交付的那笔订单现在是已完成。
  await page.getByRole("link", { name: "订单管理" }).click();
  await page.getByLabel("搜索订单").fill("buyer@example.com");
  await page.getByRole("button", { name: "搜索" }).click();
  const row = page.getByRole("row", { name: /E2E 代充服务/ });
  await expect(row.getByText("已完成")).toBeVisible();
  await row.getByRole("link").click();
  await expect(page.getByText("已充值到账，流水 TOPUP-1")).toBeVisible();
});

test("设置与权限：店主修改公告；操作员看不到系统设置", async ({ page, browser }) => {
  await login(page);
  await page.getByRole("link", { name: "系统设置" }).click();
  await page.getByLabel("公告").fill("E2E 公告：全场自动发货");
  await page.getByRole("button", { name: "保存" }).first().click();
  await expect(page.getByText("店铺信息已保存")).toBeVisible();

  await page.goto("/");
  await expect(page.getByText("E2E 公告：全场自动发货")).toBeVisible();

  await page.goto(`${E2E_ADMIN_PATH}/account`);
  await page.getByRole("button", { name: "新建操作员" }).click();
  await page.getByLabel("用户名").last().fill("helper");
  await page.getByRole("button", { name: "创建" }).click();
  await expect(page.getByText("操作员已创建")).toBeVisible();
  const password = (await page.getByText("初始密码", { exact: true }).locator("xpath=../following-sibling::div[1]").innerText()).trim();

  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const operator = await context.newPage();
  await login(operator, "helper", password);
  await expect(operator.getByRole("heading", { name: "经营概览" })).toBeVisible();
  await expect(operator.getByRole("link", { name: "系统设置" })).toHaveCount(0);
  await operator.goto(`${E2E_ADMIN_PATH}/settings`);
  await expect(operator.getByText("系统设置仅店主可以查看与修改")).toBeVisible();
  await context.close();
});
