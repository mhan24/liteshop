import { beforeEach, expect, it } from "vitest";
import { db } from "@/db";
import { products, skus } from "@/db/schema";
import { listStoreProducts } from "@/server/catalog";
import HomePage from "@/app/(shop)/page";
import { resetDb } from "../helpers";

beforeEach(resetDb);

it("把商品名里的百分号、下划线与反斜杠当作普通搜索字符", async () => {
  const rows = await db.insert(products).values([
    { name: "点卡 10%_\\", slug: "literal", status: "on" },
    { name: "点卡 10", slug: "regular", status: "on" },
  ]).returning();
  await db.insert(skus).values(rows.map((row) => ({productId: row.id, code: row.slug, name: "月付", priceCents: 100, fulfillmentType: "manual" as const, manualStock: 7})));
  for (const q of ["%", "_", "\\"]) {
    expect((await listStoreProducts({ q })).map((row) => row.slug)).toEqual(["literal"]);
  }
});

it("首页能处理重复的搜索和分类参数", async () => {
  await expect(HomePage({
    searchParams: Promise.resolve({ q: ["点卡", "充值"], category: ["cards", "topup"] }),
  })).resolves.toBeDefined();
});


it("规格搜索保留同商品的所有上架规格，库存与报价按规格取值", async () => {
  const [product] = await db.insert(products).values({name:"会员服务", slug:"subscription"}).returning();
  await db.insert(skus).values([
    { productId: product!.id, code: "MONTH", name:"月付", priceCents:100, fulfillmentType:"manual", manualStock:3 },
    { productId: product!.id, code: "YEAR", name:"年付", priceCents:900, fulfillmentType:"auto" },
    { productId: product!.id, code: "RETIRED", name:"停售", priceCents:1, fulfillmentType:"manual", status:"off", manualStock:10 },
  ]);
  const [view] = await listStoreProducts({ q: "year" });
  expect(view).toMatchObject({ slug:"subscription", priceCents:100, stock:3, skus:[
    {code:"MONTH", stock:3}, {code:"YEAR", stock:0},
  ] });
  expect(await listStoreProducts({ q:"停售" })).toEqual([]);
});
