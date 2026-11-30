import { OrderTime } from "@/components/ui/order-time";
import { DeskHeading } from "@/components/admin/desk-heading";
import Link from "next/link";
import { env } from "@/lib/env";
import { operationCounts } from "@/server/operations";
import { desc } from "drizzle-orm";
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
    db
      .select({
        id: orders.id, orderNo: orders.orderNo, email: orders.email, status: orders.status,
        createdAt: orders.createdAt, totalCents: orders.totalCents,
      })
      .from(orders)
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(15),
    operationCounts(),
  ]);
  return (
    <div className="desk-page">
      <DeskHeading title="运营待办">
        <Link className="desk-primary" href={`${env.ADMIN_PATH}/workbench`}>
          处理交付与售后 <span aria-hidden="true">→</span>
        </Link>
      </DeskHeading>
      <div className="desk-counts">
        <StatCard label="待人工交付" value={counts.manual} href={`${env.ADMIN_PATH}/workbench#manual`} />
        <StatCard label="待核款订单" value={counts.review} href={`${env.ADMIN_PATH}/orders?queue=review`} />
        <StatCard label="付款后缺货" value={counts.stock} href={`${env.ADMIN_PATH}/orders?queue=stock`} />
        <StatCard label="待售后" value={counts.support} href={`${env.ADMIN_PATH}/workbench#support`} />
      </div>

      <section className="desk-ledger">
        <div className="desk-section-title">
          <h2 id="recent-orders">最近订单</h2>
          <Link href={`${env.ADMIN_PATH}/orders`}>
            全部订单 <span aria-hidden="true">→</span>
          </Link>
        </div>
        {!recent.length ? (
          <p className="desk-empty">暂无订单</p>
        ) : (
          <div className="desk-scroll" role="region" aria-labelledby="recent-orders" tabIndex={0}>
            <table className="data-table desk-table">
              <thead>
                <tr>
                  <th scope="col">订单号</th>
                  <th scope="col">买家邮箱</th>
                  <th scope="col">下单时间</th>
                  <th scope="col" className="text-right">
                    金额
                  </th>
                  <th scope="col">订单状态</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((order) => {
                  const status = STATUS_LABEL[order.status] ?? {
                    label: order.status,
                    tone: "neutral" as const,
                  };
                  return (
                    <tr key={order.id}>
                      <th scope="row" className="data">
                        {order.orderNo}
                      </th>
                      <td>{order.email}</td>
                      <td className="data"><OrderTime value={order.createdAt} /></td>
                      <td className="data text-right">{formatMoney(order.totalCents)}</td>
                      <td>
                        <Badge
                          tone={status.tone}
                          live={order.status === "pending" || order.status === "paid"}
                        >
                          {status.label}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function StatCard({ label, value, href }: { label: string; value: number; href: string }) {
  return (
    <Link href={href} className="desk-count">
      <p>
        {label} <span aria-hidden="true">↗</span>
      </p>
      <strong className="data">{value}</strong>
    </Link>
  );
}
