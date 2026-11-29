try {
  const response = await fetch(process.argv[2], {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (body?.ok !== true) throw new Error("健康响应缺少 ok=true");
} catch (error) {
  console.error(`健康检查失败：${error.message}`);
  process.exitCode = 1;
}
