import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { activePaymentUrl } from "@/server/order-query";
import { getOrderWithItems } from "@/server/orders";
import { formatMoney } from "@/lib/money";
import { Badge } from "@/components/ui/input";
import { CounterHeader, CounterPage } from "@/components/shop/counter";
import { OrderTime } from "@/components/shop/order-time";
import { PayStatusActions } from "@/components/shop/pay-status";

export const metadata: Metadata = {
  title: "订单状态",
  robots: { index: false, follow: false },
};

const STATUS_META: Record<
  string,
  { label: string; tone: "neutral" | "green" | "yellow" | "blue"; subtitle: string }
> = {
  pending: { label: "待支付", tone: "neutral", subtitle: "付款确认后自动更新交付进度。" },
  paid: { label: "已付款 · 交付中", tone: "blue", subtitle: "已收到付款，每项商品的交付结果可单独查看。" },
  completed: { label: "已完成", tone: "green", subtitle: "订单中的商品已全部交付。" },
  closed: { label: "已关闭", tone: "neutral", subtitle: "订单已关闭，预留库存已释放。" },
  reconciling: { label: "待核实", tone: "yellow", subtitle: "收银台未返回明确结果，订单已保留待核实。" },
};

export default async function PayPage({ params }: { params: Promise<{ orderNo: string }> }) {
  const { orderNo } = await params;
  const data = await getOrderWithItems(orderNo);
  if (!data) notFound();
  const { order, items, payment } = data;
  const status = STATUS_META[order.status] ?? {
    label: order.status,
    tone: "neutral" as const,
    subtitle: "当前订单状态已更新。",
  };

  return (
    <CounterPage>
      <CounterHeader title="订单状态" back="商品目录" href="/" />
      <div className="counter-ticket">
        <section className="counter-panel space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="counter-heading">订单明细</h2>
            <Badge tone={status.tone} live={order.status === "pending" || order.status === "paid"}>
              {status.label}
            </Badge>
          </div>
          <dl className="counter-ledger">
            <div>
              <dt>订单号</dt>
              <dd className="data select-all">{order.orderNo}</dd>
            </div>
            {order.expiresAt && order.status === "pending" && (
              <div>
                <dt>付款截止</dt>
                <dd className="data"><OrderTime value={order.expiresAt} /></dd>
              </div>
            )}
          </dl>
          <ul className="counter-order-list">
            {items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <strong>{item.productName}</strong>
                  <p className="text-sm text-muted">
                    {item.skuName} × <span className="data">{item.quantity}</span>
                  </p>
                </div>
                <span className="data">{formatMoney(item.lineTotalCents)}</span>
              </li>
            ))}
          </ul>
        </section>
        <aside className="counter-stub counter-summary">
          <div>
            <p className="text-sm text-muted">订单金额</p>
            <p className="counter-amount mt-1">{formatMoney(order.totalCents)}</p>
          </div>
          <p>{status.subtitle}</p>
          {order.status === "paid" && (
            <p className="text-sm text-muted">可先查看已交付的商品，其余明细会随处理进度更新。</p>
          )}
          {order.status === "reconciling" && (
            <p className="text-sm text-tint-yellow-fg">请勿重复付款。核实完成后会自动更新状态。</p>
          )}
          {order.status === "closed" && (
            <Link href="/" className="counter-primary">
              继续选购
            </Link>
          )}
          {(order.status === "paid" || order.status === "completed") && (
            <>
              <Link href="/orders/query" className="counter-primary">
                凭查单密码查看交付
              </Link>
              <Link href="/account" className="text-center text-sm underline">
                前往会员账户
              </Link>
            </>
          )}
          <PayStatusActions
            orderNo={order.orderNo}
            status={order.status}
            paymentUrl={activePaymentUrl(order, payment)}
          />
        </aside>
      </div>
    </CounterPage>
  );
}
