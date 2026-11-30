import { localDatabaseUrl } from "./db/local-database.mts";
import { spawn } from "node:child_process";
import { once } from "node:events";

if (process.argv.length > 2) {
  console.error("用法：npm run dev:shop");
  process.exit(2);
}
localDatabaseUrl();

const children = new Set();
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

async function run(args) {
  const child = spawn(process.execPath, args, { stdio: "inherit" });
  children.add(child);
  try {
    const [code] = await once(child, "exit");
    if (!stopping && code !== 0) process.exitCode = code ?? 1;
    return code === 0 && !stopping;
  } catch (error) {
    console.error("[dev] 无法启动子进程", error.message);
    process.exitCode = 1;
    return false;
  } finally {
    children.delete(child);
  }
}

if (await run(["scripts/db/migrate.mjs"]) && await run(["--import", "tsx", "scripts/db/seed.ts"])) {
  await Promise.all([
    run(["node_modules/next/dist/bin/next", "dev"]).finally(stop),
    run(["--import", "tsx", "scripts/worker.ts"]).finally(stop),
  ]);
}
