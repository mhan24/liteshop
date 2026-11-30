import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { generateMetadata } from "@/app/layout";
import { getGatewayStatus } from "@/server/payments";
import { db } from "@/db";
import { encryptSecret } from "@/lib/secret-box";
import { getConfig, getSiteUrl, getSmtpConfig, getSupportUrl, getTurnstileClientConfig, invalidateConfig, updateConfig } from "@/server/settings";
import { resetDb } from "../helpers";

/** 有类型的站点配置：默认值、逐字段容错、并发自增、缓存失效、凭据只认密文 */
describe("站点配置（app_config）", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("空库返回全部默认值（回归：旧实现 Number(null) === 0 让默认值失效）", async () => {
    const c = await getConfig();
    expect(c.lowStockThreshold).toBe(5);
    expect(c.litepayReselect).toBe(true);
    expect(c.smtpPort).toBe(465);
  });

  it("模拟收款仍可结算，后台表单读取实际保存的 LitePay 设置", async () => {
    expect(await getGatewayStatus()).toMatchObject({ driver: "mock", ready: true, hasToken: false });
    await updateConfig({ litepayEnabled: true, litepayApiBase: "https://gateway.example.test",
      litepayTimeoutSeconds: 900, litepayReselect: true, litepayTokenEnc: encryptSecret("test-token") });
    expect(await getGatewayStatus()).toMatchObject({
      driver: "mock", ready: true, enabled: true, hasToken: true, timeoutSeconds: 900, reselect: true,
    });
  });

  it("单个字段格式不对只回落该字段默认值，不影响其它字段", async () => {
    await db.execute(sql`INSERT INTO app_config (id, data) VALUES
      (1, '{"lowStockThreshold": "abc", "smtpPort": 99999, "siteName": "店铺"}'::jsonb)`);
    invalidateConfig();
    const c = await getConfig();
    expect(c.lowStockThreshold).toBe(5);
    expect(c.smtpPort).toBe(465);
    expect(c.siteName).toBe("店铺");
  });

  it("对外地址使用后台配置的源，无效地址回落运行环境", async () => {
    await updateConfig({ siteUrl: "https://SHOP.example:8443/" });
    expect(await getSiteUrl()).toBe("https://shop.example:8443");
    expect(String((await generateMetadata()).metadataBase)).toBe("https://shop.example:8443/");
    await db.execute(sql`UPDATE app_config SET data = '{"siteUrl":"https://shop.example/wrong"}'::jsonb WHERE id = 1`);
    invalidateConfig();
    expect(await getSiteUrl()).toBe("http://localhost:3000");
  });

  it("显式设置 0 按设置值保存", async () => {
    await updateConfig({ lowStockThreshold: 0 });
    invalidateConfig();
    expect((await getConfig()).lowStockThreshold).toBe(0);
  });

  it("客服链接在 HTTPS 店铺中仍指向配置的外部主机", async () => {
    await updateConfig({ supportUrl: "https:support.example.test/contact" });
    expect(new URL((await getSupportUrl())!, "https://shop.example.test/account").href)
      .toBe("https://support.example.test/contact");
  });

  it("并发自增不丢失（行锁）", async () => {
    await Promise.all(
      Array.from({ length: 5 }, () => updateConfig((c) => ({ lowStockThreshold: c.lowStockThreshold + 1 })))
    );
    invalidateConfig();
    expect((await getConfig()).lowStockThreshold).toBe(10);
  });

  it("凭据字段只认 enc:v1 密文，明文视为未设置", async () => {
    await db.execute(sql`INSERT INTO app_config (id, data) VALUES
      (1, '{"smtpPassEnc": "plain", "turnstileEnabled": true, "turnstileSiteKey": "k", "turnstileSecretEnc": "plain"}'::jsonb)`);
    invalidateConfig();
    expect((await getSmtpConfig()).pass).toBe("");
    expect((await getTurnstileClientConfig()).enabled).toBe(false);
    await updateConfig({ smtpPassEnc: encryptSecret("p@ss") });
    expect((await getSmtpConfig()).pass).toBe("p@ss");
  });
});
