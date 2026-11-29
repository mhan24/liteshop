import { notFound, redirect } from "next/navigation";
import { CounterHeader, CounterPage } from "@/components/shop/counter";
import type { Metadata } from "next";
import { currentBuyer, ownedOrder } from "@/server/buyers";
import { readOrderView } from "@/server/order-query";
import { QueryResult } from "@/components/shop/order-query-client";
import { formatMoney } from "@/lib/money";

export const metadata: Metadata = { title: "订单详情", robots: { index: false, follow: false } };

export default async function AccountOrderPage({ params }: { params: Promise<{ orderNo: string }> }) {
  const buyer = await currentBuyer();
  if (!buyer) redirect("/account");
  const order = await ownedOrder(buyer.id, (await params).orderNo);
  const view = order && await readOrderView(order.id);
  if (!view) notFound();
  return (
    <CounterPage>
      <CounterHeader title="订单详情" back="我的订单" href="/account" />
      <QueryResult member data={{ order: view, totalDisplay: formatMoney(view.totalCents) }} />
    </CounterPage>
  );
}
