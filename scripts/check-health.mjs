import { setTimeout } from "node:timers/promises";

const attempts = process.argv[3] === "--retry" ? 3 : 1;
for (let n = 1; n <= attempts; n++) {
  try {
    const response = await fetch(process.argv[2], {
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
