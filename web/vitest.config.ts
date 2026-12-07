import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["packages/*/src/**/*.test.{ts,tsx}", "shop/src/**/*.test.{ts,tsx}", "admin/src/**/*.test.{ts,tsx}", "tests/**/*.test.ts"],
  },
});
