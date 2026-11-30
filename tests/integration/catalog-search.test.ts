import { beforeEach, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import sitemap from "@/app/sitemap";
import { readCardInventory } from "@/server/inventory";
import { cards, categories, products, skus } from "@/db/schema";
import { getCategoryBySlug, getCheckoutSkus, getProductBySlug, listAllProducts, listStoreProducts } from "@/server/catalog";
import HomePage from "@/app/(shop)/page";
import { countCardReads, resetDb, seedAutoProduct } from "../helpers";

beforeEach(resetDb);

it("商品目录和详情输出规范图片地址，已有的无效地址不传给前台", async () => {
  const { productId } = await seedAutoProduct("photo", 1);
  for (const [stored, expected] of [
    ["https:cdn.example.test/photo.png", "https://cdn.example.test/photo.png"],
    ["file:///unavailable", null],
  ] as const) {
    await db.update(products).set({ imageUrl: stored }).where(eq(products.id, productId));
    expect((await getProductBySlug("photo"))?.imageUrl).toBe(expected);
    expect((await listStoreProducts())[0]?.imageUrl).toBe(expected);
    expect((await listAllProducts())[0]?.imageUrl).toBe(stored);
  }
});

it("目录遇到无法存入数据库的搜索词或路径时返回无匹配结果", async () => {
  await seedAutoProduct("visible", 1);
  for (const input of ["复制\0内容", "\ud800"]) {
    expect(await listStoreProducts({ q: input })).toEqual([]);
    expect(await listStoreProducts({ categorySlug: input })).toEqual([]);
    expect(await getCategoryBySlug(input)).toBeNull();
    expect(await getProductBySlug(input)).toBeNull();
  }
});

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

it("结算只取选中的在售规格，分别计算卡密与人工库存", async () => {
  const { productId, skuId } = await seedAutoProduct("quote-cards", 3);
  const [manual, retired] = await db.insert(skus).values([
    { productId, code: "manual", name: "人工", priceCents: 100, fulfillmentType: "manual", manualStock: 2 },
    { productId, code: "retired", name: "停售", priceCents: 100, fulfillmentType: "manual", status: "off" },
  ]).returning();
  const other = await seedAutoProduct("other-product", 5);
  const ids = [skuId, manual!.id, retired!.id, other.skuId + 1];
  const quote = await getCheckoutSkus(ids);
  expect(quote.map(({ id, stock }) => [id, stock])).toEqual([[skuId, 3], [manual!.id, 2]]);
  const detail = await getProductBySlug("quote-cards");
  expect(detail).toMatchObject({ stock: 5, skus: [{ id: skuId, stock: 3 }, { id: manual!.id, stock: 2 }] });
  await db.insert(products).values({ slug: "empty", name: "无规格", editVersion: 4 });
  expect(await getProductBySlug("empty")).toBeNull();
  const admin = await listAllProducts();
  expect(admin.find((product) => product.slug === "empty")).toMatchObject({ editVersion: 4, skus: [] });
  expect(admin.find((product) => product.id === productId)?.skus[1]).toMatchObject({ id: manual!.id, manualStock: 2 });
  expect(admin.find((product) => product.id === productId)?.skus.at(-1)).toMatchObject({
    id: retired!.id, status: "off", editVersion: retired!.editVersion,
  });
});

it("单品库存查询只读取该商品规格的可用卡密", async () => {
  const [other] = await db.insert(products).values({ slug: "other", name: "其他商品" }).returning();
  await db.execute(sql`INSERT INTO skus(product_id,code,name,price_cents,fulfillment_type)
    SELECT ${other!.id}, 'bulk-' || i, '库存', 100, 'auto' FROM generate_series(1,100) i`);
  await db.execute(sql`INSERT INTO card_batches(sku_id,label) SELECT id, '测试批次' FROM skus`);
  await db.execute(sql`INSERT INTO cards(sku_id,batch_id,content)
    SELECT sku_id, id, 'card-' || n FROM card_batches CROSS JOIN generate_series(1,50) n`);
  await seedAutoProduct("target", 3);
  await db.execute(sql`ANALYZE cards, skus, products`);

  // 对详情入口实际执行的 SQL 检查读取量，耗时容易受机器负载影响。
  const capture = vi.spyOn(pool, "query");
  try {
    expect((await getProductBySlug("target"))?.stock).toBe(3);
    expect(await countCardReads(capture.mock.lastCall!)).toBe(3);
    await listAllProducts();
    expect(await countCardReads(capture.mock.lastCall!)).toBe(0);
  } finally {
    capture.mockRestore();
  }
});

it("库存列表在卡密变动时按同一快照展示规格、明细和批次", async () => {
  const { skuId } = await seedAutoProduct("stock-snapshot", 1);
  let reading!: ReturnType<typeof readCardInventory>;
  await db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE card_batches IN ACCESS EXCLUSIVE MODE`);
    reading = readCardInventory();
    await vi.waitFor(async () => {
      const result = await tx.execute(sql`SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
        AND relation = 'card_batches'::regclass AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
      expect(result.rows[0]?.waiting).toBe(true);
    }, { timeout: 3000 });
    await tx.delete(cards).where(eq(cards.skuId, skuId));
  });
  const first = await reading;
  expect(first.skuRows[0]?.available).toBe(1);
  expect(first.batches[0]?.available).toBe(1);
  expect(first.pageRows).toHaveLength(1);
  const next = await readCardInventory();
  expect(next.skuRows[0]?.available).toBe(0);
  expect(next.batches[0]?.available).toBe(0);
  expect(next.pageRows).toHaveLength(0);
});

it("站点地图收录售罄商品和空分类，跳过下架商品与没有上架规格的商品", async () => {
  await db.insert(categories).values({ name: "空分类", slug: "empty" });
  const rows = await db.insert(products).values([
    { name: "售罄", slug: "sold-out" }, { name: "无规格", slug: "no-skus" },
    { name: "规格下架", slug: "retired-skus" }, { name: "商品下架", slug: "hidden", status: "off" },
  ]).returning();
  for (const product of rows.filter((p) => p.slug !== "no-skus")) {
    await db.insert(skus).values({ productId: product.id, code: product.slug, name: "默认", priceCents: 100,
      fulfillmentType: "auto", status: product.slug === "retired-skus" ? "off" : "on" });
  }
  expect((await sitemap()).map((entry) => new URL(entry.url).pathname))
    .toEqual(["/", "/category/empty", "/products/sold-out"]);
});
