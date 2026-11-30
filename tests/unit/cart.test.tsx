import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CartItem, useCart } from "@/components/shop/cart";

// Exercise the provider's client snapshot without a DOM rendering dependency.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => CartItem[]) => getSnapshot(),
}));

const item = { skuId: 1, stock: 99, skuName: "月付", fulfillmentType: "auto" as const, inputFields: [], slug: "basic", name: "基础版", priceCents: 100 };

async function cartFrom(storage: Pick<Storage, "setItem" | "getItem">, locks?: Pick<LockManager, "request">) {
  vi.stubGlobal("window", { localStorage: storage, navigator: { locks } });
  const cart = await import("@/components/shop/cart");
  let snapshot: ReturnType<typeof useCart>;
  function Observe() {
    snapshot = cart.useCart();
    return null;
  }
  return () => {
    renderToStaticMarkup(<cart.CartProvider><Observe /></cart.CartProvider>);
    return snapshot;
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("购物车", () => {
  it("负数数量按一件处理，显式移除才会删除商品", async () => {
    let raw: string | null = null;
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    await getCart().add(item, 3);
    const line = getCart().items[0]!;
    await getCart().setQuantity(line, -1);
    expect(getCart().items).toEqual([{ ...line, quantity: 1 }]);
    await getCart().remove(line);
    expect(getCart().items).toEqual([]);
  });

  it("损坏的结算凭据既不能取回回执，也不影响重新下单及其他邮箱的有效凭据", async () => {
    const { checkoutDigest, checkoutScope, pendingCheckout, useHasPendingCheckout } = await import("@/lib/pending-checkout");
    const scope = checkoutScope();
    const slot = scope + await checkoutDigest("buyer@test.dev");
    const otherSlot = scope + await checkoutDigest("other@test.dev");
    const values: Record<string, string> = { [slot]: "incomplete" };
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("sessionStorage", Object.assign(values, {
      getItem: (key: string) => values[key] ?? null,
      setItem: (key: string, value: string) => { values[key] = value; },
    }));
    expect(useHasPendingCheckout(scope)).toBe(false);
    expect(await pendingCheckout(scope, "Buyer@Test.dev", true)).toBeNull();
    const existing = crypto.randomUUID().toUpperCase();
    values[otherSlot] = existing;
    expect(useHasPendingCheckout(scope)).toBe(true);
    const ticket = await pendingCheckout(scope, "buyer@test.dev", false);
    expect(ticket).toMatchObject({ slot, isNew: true, key: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(values[slot]).toBe(ticket!.key);
    expect(await pendingCheckout(scope, "other@test.dev", true)).toEqual({ slot: otherSlot, key: existing, isNew: false });
  });

  it("同一规格多次加购在持锁读取当前数量后按可售库存封顶", async () => {
    let raw: string | null = null;
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    await getCart().add({ ...item, stock: 1 }, 1);
    await getCart().add({ ...item, stock: 1 }, 1);
    expect(getCart().count).toBe(1);
    await getCart().add({ ...item, stock: 3 }, 8);
    expect(getCart().count).toBe(3);
    await getCart().add({ ...item, stock: 2 }, 1);
    expect(getCart().count).toBe(3);
  });

  it("复制结算标签页后同一订单的回执只扣一次，另一笔订单仍独立扣车", async () => {
    let raw: string | null = null;
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    await getCart().add(item, 2);
    const purchased = getCart().items[0]!;
    await getCart().add(item, 5);
    await getCart().removePurchased([purchased], "a".repeat(64));
    await getCart().removePurchased([purchased], "b".repeat(64));
    await getCart().removePurchased([purchased], "a".repeat(64));
    expect(getCart().count).toBe(3);
  });

  it.each(["quantity", "remove"])("另一页移除并重加后，针对旧行的 %s 操作不改动新的一行", async (operation) => {
    let raw: string | null = null;
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    await getCart().add(item, 1);
    const original = getCart().items[0]!;
    await getCart().clear();
    await getCart().add(item, 2);
    if (operation === "quantity") await getCart().setQuantity(original, 8);
    else await getCart().remove(original);
    expect(getCart().count).toBe(2);
  });

  it("清空或移除后重加同款，旧订单回执不会扣除新的一行", async () => {
    let raw: string | null = null;
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    await getCart().add(item, 1);
    const submitted = getCart().items[0]!;
    await getCart().clear();
    await getCart().add(item, 1);
    await getCart().removePurchased([submitted], "a".repeat(64));
    expect(getCart().count).toBe(1);
    expect(getCart().items[0]!.cartLineId).not.toBe(submitted.cartLineId);
  });

  it("读取旧数据时过滤无效行，按实际订单扣除数量并保留其他标签页的加购", async () => {
    let raw = JSON.stringify([null, { ...item, quantity: 2 }, { ...item, quantity: "3" }]);
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    expect(getCart().count).toBe(2);
    const checkout = getCart();
    const other = { ...item, skuId: 2, skuName: "年付", quantity: 1 };
    raw = JSON.stringify([{ ...item, quantity: 3 }, other]);
    const receipt = "a".repeat(64);
    await checkout.removePurchased([{ skuId: item.skuId, quantity: 2 }], receipt);
    expect(JSON.parse(raw)).toEqual([{ ...item, quantity: 1, appliedReceipts: [receipt] }, other]);
  });

  it("跨标签页加购和订单扣减均在获得同一把锁后读取最新数量", async () => {
    const release = Promise.withResolvers<void>();
    let tail = release.promise;
    const request = vi.fn((_key: string, change: () => void) => (tail = tail.then(change)));
    let raw = JSON.stringify([{ ...item, quantity: 1 }]);
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } },
      { request: request as LockManager["request"] });
    const cart = getCart();
    const add = cart.add(item, 2);
    const removePurchased = cart.removePurchased([{ skuId: item.skuId, quantity: 1 }], "a".repeat(64));
    // 持锁的另一页先提交 4 件，本页两个操作随后依次执行。
    raw = JSON.stringify([{ ...item, quantity: 4 }]);
    release.resolve();
    await Promise.all([add, removePurchased]);
    expect(request.mock.calls.map(([key]) => key)).toEqual(["liteshop_cart_v3", "liteshop_cart_v3"]);
    expect(getCart().count).toBe(5);
  });

  it("浏览器拒绝写入存储后，本页后续加购与移除继续使用内存", async () => {
    const getCart = await cartFrom({
      getItem: () => null,
      setItem: () => { throw new Error("storage unavailable"); },
    });
    await getCart().add(item, 1);
    await getCart().add(item, 2);
    expect(getCart().count).toBe(3);
    await getCart().remove(getCart().items[0]!);
    expect(getCart().items).toEqual([]);
  });
});
