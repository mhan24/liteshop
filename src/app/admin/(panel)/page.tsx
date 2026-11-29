import Link from "next/link";
import { env } from "@/lib/env";
import { operationCounts } from "@/server/operations";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { requireAdminPageSession } from "@/server/admin-auth";
import { orders } from "@/db/schema";
import { formatMoney } from "@/lib/money";
import { Badge } from "@/components/ui/input";

export const dynamic = "force-dynamic";

const STATUS_LABEL: Record<string, { label: string; tone: "neutral" | "green" | "yellow" | "blue" }> = {
  pending: { label: "待支付", tone: "neutral" },
  paid: { label: "交付中", tone: "blue" },
  completed: { label: "已完成", tone: "green" },
  closed: { label: "已关闭", tone: "neutral" },
  reconciling: { label: "待核实", tone: "yellow" },
};

export default async function AdminDashboard() {
  await requireAdminPageSession();
  const [recent, counts] = await Promise.all([
    db.select().from(orders).orderBy(sql`created_at desc`).limit(15),
    operationCounts(),
  ]);
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">运营待办</h1>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard label="待人工交付" value={counts.manual} href={`${env.ADMIN_PATH}/workbench#manual`} />
        <StatCard label="待核款订单" value={counts.review} href={`${env.ADMIN_PATH}/orders?queue=review`} />
        <StatCard label="付款后缺货" value={counts.stock} href={`${env.ADMIN_PATH}/orders?queue=stock`} />
        <StatCard label="待售后" value={counts.support} href={`${env.ADMIN_PATH}/workbench#support`} />
      </div>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">最近订单</h2>
        <ul className="divide-y divide-line rounded-md border border-line bg-surface">
          {recent.length === 0 ? (
            <li className="p-4 text-sm text-muted">暂无订单</li>
          ) : (
            recent.map((o) => {
              const status = STATUS_LABEL[o.status] ?? { label: o.status, tone: "neutral" as const };
              return (
                <li key={o.id} className="flex items-center justify-between gap-4 p-3 text-sm">
                  <div className="min-w-0">
                    <p className="font-mono text-xs">{o.orderNo}</p>
                    <p className="truncate text-xs text-muted">{o.email}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span><span className="data">{formatMoney(o.totalCents)}</span></span>
                    <Badge tone={status.tone} live={o.status === "pending" || o.status === "paid"}>
                      {status.label}
                    </Badge>
                  </div>
                </li>
              );
            })
          )}
        </ul>
      </section>
    </div>
  );
}

function StatCard({ label, value, href }: { label: string; value: number; href: string }) {
  return (
    <Link href={href} className="rounded-md border border-line bg-surface p-4 hover:border-line-strong">
      <p className="text-xs text-muted">{label}</p>
      <p className="data mt-1 text-2xl font-semibold">{value}</p>
    </Link>
  );
}
