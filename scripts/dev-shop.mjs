import { localDatabaseUrl } from "./db/local-database.mts";
import { spawn, execFileSync } from "node:child_process";

localDatabaseUrl();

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
