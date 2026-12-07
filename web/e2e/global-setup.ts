import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_ADMIN, E2E_ADMIN_PATH, E2E_PORT } from "./playwright.config";

const here = dirname(fileURLToPath(import.meta.url));
const binary = resolve(here, "../../bin/liteshop");
const origin = `http://127.0.0.1:${E2E_PORT}`;

/** 以店主身份调用后台接口，用来准备测试商品。 */
async function adminClient() {
  const login = await fetch(`${origin}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(E2E_ADMIN),
  });
  if (!login.ok) throw new Error(`后台登录失败：${login.status} ${await login.text()}`);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const { csrfToken } = (await login.json()) as { csrfToken: string };
  return async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(origin + path, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrfToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  };
}

export default async function globalSetup() {
  const databaseURL = process.env.E2E_DATABASE_URL;
  if (!databaseURL) throw new Error("请设置 E2E_DATABASE_URL（指向一个空数据库），或直接运行 make e2e");
  if (!existsSync(binary)) throw new Error(`找不到 ${binary}，请先运行 make build`);

  const env = {
    ...process.env,
    DATABASE_URL: databaseURL,
    LISTEN_ADDR: `127.0.0.1:${E2E_PORT}`,
    SITE_URL: origin,
    ADMIN_PATH: E2E_ADMIN_PATH,
    PAYMENT_DRIVER: "mock",
    SESSION_SECRET: "e2e-session-secret-e2e-session-secret-0123456789",
    DATA_ENCRYPTION_KEYS: `e2e:${"ab".repeat(32)}`,
    ADMIN_USER: E2E_ADMIN.username,
    ADMIN_PASSWORD: E2E_ADMIN.password,
    LOG_LEVEL: "warn",
  };
  for (const command of ["migrate", "seed"]) {
    const result = spawnSync(binary, [command], { env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`liteshop ${command} 失败：${result.stderr || result.stdout}`);
  }

  const server = spawn(binary, ["serve"], { env, stdio: ["ignore", "inherit", "inherit"] });
  const stop = async () => {
    if (server.exitCode !== null) return;
    server.kill("SIGTERM");
    await new Promise((done) => server.once("exit", done));
  };

  try {
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (server.exitCode !== null) throw new Error("liteshop serve 启动后立即退出");
      const healthy = await fetch(`${origin}/api/health`).then((r) => r.ok, () => false);
      if (healthy) break;
      if (Date.now() > deadline) throw new Error("等待 liteshop serve 就绪超时");
      await new Promise((r) => setTimeout(r, 200));
    }

    const admin = await adminClient();
    const category = await admin<{ id: number }>("POST", "/api/admin/categories", { slug: "gift-cards", name: "礼品卡", description: "付款后自动发货" });
    const card = await admin<{ id: number }>("POST", "/api/admin/products", {
      categoryId: category.id, slug: "e2e-gift-card", name: "E2E 礼品卡", description: "自动发货的测试商品。", status: "on",
    });
    const cardSku = await admin<{ id: number }>("POST", `/api/admin/products/${card.id}/skus`, {
      code: "E2E-CARD-10", name: "10 美元面值", priceCents: 1000, status: "on", fulfillment: "auto",
    });
    await admin("POST", `/api/admin/skus/${cardSku.id}/cards`, {
      label: "e2e", cards: Array.from({ length: 20 }, (_, i) => `E2E-CARD-${String(i + 1).padStart(4, "0")}`).join("\n"),
    });
    const topup = await admin<{ id: number }>("POST", "/api/admin/products", {
      slug: "e2e-topup", name: "E2E 代充服务", description: "人工处理的测试商品。", status: "on",
    });
    await admin("POST", `/api/admin/products/${topup.id}/skus`, {
      code: "E2E-TOPUP", name: "标准档", priceCents: 2550, status: "on", fulfillment: "manual", manualStock: 5, inputFields: ["充值账号"],
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
