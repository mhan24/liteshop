import { describe, expect, it } from "vitest";
import { centsToInput, parseCents } from "./api";

describe("parseCents", () => {
  it("解析美元金额为分，不经过浮点运算", () => {
    expect(parseCents("12")).toBe(1200);
    expect(parseCents("12.5")).toBe(1250);
    expect(parseCents(" 0.07 ")).toBe(7);
    expect(parseCents("19.99")).toBe(1999);
    expect(parseCents("999999.99")).toBe(99999999);
  });

  it("拒绝不合法的输入", () => {
    for (const bad of ["", "abc", "-1", "1.234", "1,000", ".5", "1e3", "12345678"]) {
      expect(parseCents(bad)).toBeNull();
    }
  });

  it("与 centsToInput 互逆", () => {
    for (const cents of [1, 7, 100, 1250, 1999, 99999999]) {
      expect(parseCents(centsToInput(cents))).toBe(cents);
    }
  });
});
