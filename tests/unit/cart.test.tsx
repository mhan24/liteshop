import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CartItem, useCart } from "@/components/shop/cart";

// Exercise the provider's client snapshot without a DOM rendering dependency.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => CartItem[]) => getSnapshot(),
}));

const item = { skuId: 1, skuName: "月付", fulfillmentType: "auto" as const, inputFields: [], slug: "basic", name: "基础版", priceCents: 100 };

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
  it("清空或移除后重加同款，旧订单回执不会扣除新的一行", async () => {
    let raw: string | null = null;
    const getCart = await cartFrom({ getItem: () => raw, setItem: (_key, value) => { raw = value; } });
    await getCart().add(item, 1);
    const submitted = getCart().items[0]!;
    await getCart().clear();
    await getCart().add(item, 1);
    await getCart().removePurchased([submitted]);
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
    await checkout.removePurchased([{ skuId: item.skuId, quantity: 2 }]);
    expect(JSON.parse(raw)).toEqual([{ ...item, quantity: 1 }, other]);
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
    const removePurchased = cart.removePurchased([{ skuId: item.skuId, quantity: 1 }]);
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
    await getCart().remove(item.skuId);
    expect(getCart().items).toEqual([]);
  });
});
