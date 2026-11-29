import { createHash, timingSafeEqual } from "node:crypto";
import { runMaintenance } from "@/server/maintenance";
import { errorCategory } from "@/lib/error-category";
import { env } from "@/lib/env";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** 已鉴权的手动维护入口，和独立 Worker 使用同一把数据库锁。 */
export async function POST(request: Request) {
  if (!isAuthorized(request.headers.get("authorization"))) {
    return new Response("forbidden", { status: 403 });
  }
  if (!rateLimit("cron", 10, 60_000).ok) {
    return new Response("too many", { status: 429 });
  }

  try {
    return Response.json(await runMaintenance());
  } catch (error) {
    console.error("[maintenance] 维护失败", errorCategory(error));
    return Response.json({ ok: false }, { status: 500 });
  }
}

/** Authorization: Bearer <CRON_SECRET>（不走 query：密钥会进访问日志）；常量时间比较 */
function isAuthorized(header: string | null): boolean {
  if (!env.CRON_SECRET || !header?.startsWith("Bearer ")) return false;
  const given = createHash("sha256").update(header.slice(7)).digest();
  const expected = createHash("sha256").update(env.CRON_SECRET).digest();
  return timingSafeEqual(given, expected);
}
