import { describe, expect, it } from "vitest";
import { clampQuantity } from "./number-stepper";
import { pageCount } from "./pagination";

describe("clampQuantity", () => {
  it("收敛到库存范围内的整数", () => {
    expect(clampQuantity(0, 1, 5)).toBe(1);
    expect(clampQuantity(9, 1, 5)).toBe(5);
    expect(clampQuantity(2.9, 1, 5)).toBe(2);
    expect(clampQuantity(Number.NaN, 1, 5)).toBe(1);
  });
  it("库存低于下限时仍返回下限", () => {
    expect(clampQuantity(3, 1, 0)).toBe(1);
  });
});

describe("pageCount", () => {
  it("至少一页", () => {
    expect(pageCount(0, 20)).toBe(1);
    expect(pageCount(20, 20)).toBe(1);
    expect(pageCount(21, 20)).toBe(2);
  });
});
