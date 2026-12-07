import { describe, expect, it } from "vitest";
import { maskCard, previewImport } from "./inventory";

describe("maskCard", () => {
  it("短卡密完全遮罩，长卡密只露首尾", () => {
    expect(maskCard("ABC")).toBe("•••");
    expect(maskCard("12345678")).toBe("••••••••");
    expect(maskCard("ABCD-EFGH-IJKL")).toBe("ABCD••••••••KL");
    expect(maskCard("X".repeat(100))).toBe(`XXXX${"•".repeat(12)}XX`);
  });
});

describe("previewImport", () => {
  it("忽略空行并统计输入内部的重复", () => {
    expect(previewImport("")).toEqual({ lines: 0, duplicates: 0 });
    expect(previewImport("a\n\n b \nb\na\nc\n")).toEqual({ lines: 5, duplicates: 2 });
  });
});
