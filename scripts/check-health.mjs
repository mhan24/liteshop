import { createRequire } from "node:module";
import { setTimeout } from "node:timers/promises";

// Node 24 可从 CommonJS 包直接加载此 TS 模块，避免每次容器探活都报告模块类型警告。
const { readBoundedBody } = createRequire(import.meta.url)("../src/lib/bounded-body.ts");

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
    const body = JSON.parse(await readBoundedBody(response.body));
    if (body?.ok !== true) throw new Error("健康响应缺少 ok=true");
    break;
  } catch (error) {
    const reason = error instanceof SyntaxError ? "健康响应不是有效 JSON" : error.message;
    console.error(`健康检查失败（${n}/${attempts}）：${reason}`);
    if (n === attempts) process.exitCode = 1;
    else await setTimeout(1000);
  }
}
