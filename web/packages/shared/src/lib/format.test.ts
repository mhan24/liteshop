import { describe, expect, it } from "vitest";
import { resolveAdminBase } from "./admin-base";
import { formatBeijingTime, formatCents, formatCountdown } from "./format";

describe("formatCents", () => {
  it("按分格式化并补齐两位小数", () => {
    expect(formatCents(1)).toBe("0.01");
    expect(formatCents(1990)).toBe("19.90");
    expect(formatCents(123456789)).toBe("1,234,567.89");
    expect(formatCents(-250)).toBe("-2.50");
  });
});

describe("formatBeijingTime", () => {
  it("始终按北京时间输出，与运行环境时区无关", () => {
    expect(formatBeijingTime("2026-01-01T16:30:05Z")).toBe("2026-01-02 00:30");
    expect(formatBeijingTime("2026-01-01T16:30:05Z", true)).toBe("2026-01-02 00:30:05");
  });
  it("无效时间显示占位符", () => {
    expect(formatBeijingTime("not-a-date")).toBe("—");
  });
});

describe("formatCountdown", () => {
  it("格式化剩余时间", () => {
    expect(formatCountdown(0)).toBe("00:00");
    expect(formatCountdown(-5)).toBe("00:00");
    expect(formatCountdown(899.9)).toBe("14:59");
    expect(formatCountdown(3725)).toBe("1:02:05");
  });
});

describe("resolveAdminBase", () => {
  it("使用服务端替换后的路径", () => {
    expect(resolveAdminBase("/ops/console", "/admin/")).toBe("/ops/console");
  });
  it("占位符未被替换（开发模式）时回退到 Vite base", () => {
    expect(resolveAdminBase("__LS_ADMIN_BASE__", "/admin/")).toBe("/admin");
    expect(resolveAdminBase(null, "/admin/")).toBe("/admin");
  });
});
