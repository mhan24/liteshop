import { errorCategory } from "@/lib/error-category";
import { setTimeout } from "node:timers/promises";
import { pool } from "@/db";
import { runMaintenance } from "@/server/maintenance";

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());

async function main() {
  const once = process.argv.includes("--once");
  try {
    do {
      try {
        const result = await runMaintenance();
        console.info("[worker]", result);
      } catch (error) {
        if (once) throw error;
        console.error("[worker] maintenance failed", errorCategory(error));
      }
      if (once || stop.signal.aborted) break;
      await setTimeout(60_000, undefined, { signal: stop.signal }).catch((error) => {
        if (!stop.signal.aborted) throw error;
      });
    } while (!stop.signal.aborted);
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error("[worker] maintenance failed", errorCategory(err));
  process.exitCode = 1;
});
