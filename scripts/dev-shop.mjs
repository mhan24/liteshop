import { spawn, execFileSync } from "node:child_process";

const url = new URL(process.env.DATABASE_URL || "");
if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
  throw new Error("演示初始化仅支持本机开发数据库");
}

execFileSync(process.execPath, ["scripts/db/migrate.mjs"], { stdio: "inherit" });
execFileSync(process.execPath, ["--import", "tsx", "scripts/db/seed.ts"], { stdio: "inherit" });
const children = [
  spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev"], { stdio: "inherit" }),
  spawn(process.execPath, ["--import", "tsx", "scripts/worker.ts"], { stdio: "inherit" }),
];
function stop() {
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
for (const child of children) {
  child.once("exit", (code) => {
    if (code) process.exitCode = code;
    stop();
  });
}
