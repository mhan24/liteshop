import { setTimeout } from "node:timers/promises";

const args = process.argv.slice(2);
const url = URL.parse(args[0] ?? "");
if (!url || !["http:", "https:"].includes(url.protocol) ||
    (args.length !== 1 && !(args.length === 2 && args[1] === "--retry"))) {
  console.error("用法：node scripts/check-health.mjs <HTTP(S) 地址> [--retry]");
  process.exit(2);
}
const attempts = args.length === 2 ? 3 : 1;
for (let n = 1; n <= attempts; n++) {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const body = await response.json();
    if (body?.ok !== true) throw new Error("健康响应缺少 ok=true");
    break;
  } catch (error) {
    console.error(`健康检查失败（${n}/${attempts}）：${error.message}`);
    if (n === attempts) process.exitCode = 1;
    else await setTimeout(1000);
  }
}
