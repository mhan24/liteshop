import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";

const base = { AUTH_SECRET: "x".repeat(32), DATABASE_URL: "postgres://localhost/liteshop_test" };

describe("环境变量校验", () => {
  it("回归：生产环境禁止 mock 支付驱动（mock 收银台对任何人开放「确认支付」）", () => {
    expect(() => parseEnv({ ...base, NODE_ENV: "production", PAYMENT_DRIVER: "mock" })).toThrow(/PAYMENT_DRIVER/);
    expect(parseEnv({ ...base, NODE_ENV: "production", PAYMENT_DRIVER: "auto" }).PAYMENT_DRIVER).toBe("auto");
    expect(parseEnv({ ...base, NODE_ENV: "test", PAYMENT_DRIVER: "mock" }).PAYMENT_DRIVER).toBe("mock");
  });

  it("数据库连接须显式指向 PostgreSQL", () => {
    for (const value of [undefined, "", "https://example.test/db"]) {
      expect(() => parseEnv({ ...base, DATABASE_URL: value })).toThrow(/DATABASE_URL/);
    }
  });

  it("开发环境允许模板中的空管理员哈希", () => {
    expect(parseEnv({ ...base, NODE_ENV: "development", ADMIN_PASSWORD_HASH: "" }).ADMIN_PASSWORD_HASH).toBe("");
  });

  it("监听端口只接受 1 到 65535 的十进制数字，包括显式设置站点地址时", () => {
    for (const PORT of ["65536", "1e3", "0x50", "12.5", "0", ""]) {
      expect(() => parseEnv({ ...base, PORT, SITE_URL: "https://shop.example" })).toThrow(/PORT/);
    }
    for (const PORT of ["1", "03000", "65535"]) {
      expect(parseEnv({ ...base, PORT }).PORT).toBe(Number(PORT));
    }
    expect(parseEnv(base).PORT).toBe(3000);
  });

  it("SITE_URL 使用 HTTP(S) 源地址，保留端口", () => {
    expect(parseEnv({ ...base, SITE_URL: "https://Shop.Example:8443/" }).SITE_URL).toBe("https://shop.example:8443");
    expect(parseEnv({ ...base, PORT: "3100" }).SITE_URL).toBe("http://localhost:3100");
    for (const url of ["ftp://shop.example", "https://shop.example/sub", "https://shop.example/?q=1", "https://shop.example/#top", "https://name@shop.example"]) {
      expect(() => parseEnv({ ...base, SITE_URL: url })).toThrow(/SITE_URL/);
    }
  });

  it("站点地址按主机名或 IP 匹配元数据地址，保留普通域名与本机网关", () => {
    for (const host of ["metadata.google.internal.", "instance-data.ec2.internal.", "169.254.1.2", "[::ffff:169.254.1.2]", "[::ffff:100.100.100.200]"]) {
      expect(() => parseEnv({ ...base, SITE_URL: `http://${host}` })).toThrow(/SITE_URL/);
    }
    for (const host of ["169.254.shop.example", "litepay", "[::1]"]) {
      expect(parseEnv({ ...base, SITE_URL: `http://${host}` }).SITE_URL).toBe(`http://${host}`);
    }
  });

  it("ADMIN_PATH 规范化，且不能占用 /api、/_next", () => {
    expect(parseEnv({ ...base, ADMIN_PATH: "/secret/" }).ADMIN_PATH).toBe("/secret");
    expect(parseEnv(base).ADMIN_PATH).toBe("/admin");
    for (const path of ["/checkout/", "/account/orders", "/orders/query", "/products/example", "/pay/mock"]) {
      expect(() => parseEnv({ ...base, ADMIN_PATH: path })).toThrow(/ADMIN_PATH/);
    }
    expect(parseEnv({ ...base, ADMIN_PATH: "/orders/ops" }).ADMIN_PATH).toBe("/orders/ops");
    expect(() => parseEnv({ ...base, ADMIN_PATH: "/api/x" })).toThrow(/ADMIN_PATH/);
    expect(() => parseEnv({ ...base, ADMIN_PATH: "//ops" })).toThrow(/ADMIN_PATH/);
    expect(() => parseEnv({ ...base, ADMIN_PATH: "/ops//login" })).toThrow(/ADMIN_PATH/);
  });
});
