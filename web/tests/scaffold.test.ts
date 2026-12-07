// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { THEME_STORAGE_KEY } from "../packages/shared/src/lib/theme";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8");

describe("主题启动脚本", () => {
  it("两个应用完全一致，并与 useTheme 使用同一个存储键", () => {
    const shop = read("shop/public/theme-init.js");
    expect(read("admin/public/theme-init.js")).toBe(shop);
    expect(shop).toContain(`"${THEME_STORAGE_KEY}"`);
  });
});

describe("后台入口", () => {
  it("保留 Go 服务启动时替换的占位符", () => {
    expect(read("admin/index.html")).toContain('<meta name="ls-admin-base" content="__LS_ADMIN_BASE__"');
    expect(read("admin/vite.config.ts")).toContain('"__LS_ADMIN_BASE__"');
  });
  it("入口页不含内联脚本（CSP 为 script-src 'self'）", () => {
    for (const app of ["shop", "admin"]) {
      expect(read(`${app}/index.html`)).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    }
  });
});
