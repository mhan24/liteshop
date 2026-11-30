import { db } from "@/db";
import { orders } from "@/db/schema";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    // 只读连接会拒绝带行锁的查询。LIMIT 0 使探针无需读取或锁住订单行。
    await db.select({ id: orders.id }).from(orders).limit(0).for("no key update");
    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
