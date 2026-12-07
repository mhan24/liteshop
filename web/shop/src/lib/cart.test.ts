import { describe, expect, it } from "vitest";
import { addLine, MAX_CART_LINES, MAX_LINE_QUANTITY, parseCart, removeLine, setLineQuantity } from "./cart";

describe("parseCart", () => {
  it("丢弃损坏或不合法的内容", () => {
    expect(parseCart(null)).toEqual([]);
    expect(parseCart("{oops")).toEqual([]);
    expect(parseCart('{"skuId":1}')).toEqual([]);
    expect(parseCart('[{"skuId":"1","quantity":1},{"skuId":-2,"quantity":1},null,{"skuId":3,"quantity":2}]')).toEqual([
      { skuId: 3, quantity: 2 },
    ]);
  });

  it("去重并把数量限制在允许范围内", () => {
    expect(parseCart('[{"skuId":1,"quantity":500},{"skuId":1,"quantity":2},{"skuId":2,"quantity":0}]')).toEqual([
      { skuId: 1, quantity: MAX_LINE_QUANTITY },
      { skuId: 2, quantity: 1 },
    ]);
  });
});

describe("购物车操作", () => {
  it("同一规格累加数量且不超过上限", () => {
    let lines = addLine([], 1, 2)!;
    lines = addLine(lines, 1, 3)!;
    expect(lines).toEqual([{ skuId: 1, quantity: 5 }]);
    expect(addLine(lines, 1, 200)).toEqual([{ skuId: 1, quantity: MAX_LINE_QUANTITY }]);
  });

  it("种类已满时拒绝新规格，但仍可累加已有规格", () => {
    const full = Array.from({ length: MAX_CART_LINES }, (_, i) => ({ skuId: i + 1, quantity: 1 }));
    expect(addLine(full, 999, 1)).toBeNull();
    expect(addLine(full, 1, 1)![0]).toEqual({ skuId: 1, quantity: 2 });
  });

  it("修改数量与删除", () => {
    const lines = [{ skuId: 1, quantity: 1 }, { skuId: 2, quantity: 1 }];
    expect(setLineQuantity(lines, 2, 7)).toEqual([{ skuId: 1, quantity: 1 }, { skuId: 2, quantity: 7 }]);
    expect(removeLine(lines, 1)).toEqual([{ skuId: 2, quantity: 1 }]);
  });
});
