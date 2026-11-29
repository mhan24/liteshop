import { notFound, redirect } from "next/navigation";
import Link from "next/link";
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
  if (!order) notFound();
  const view = await readOrderView(order);
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <Link href="/account" className="text-sm text-muted">
        返回我的订单
      </Link>
      <h1 className="text-3xl font-semibold">订单详情</h1>
      <QueryResult member data={{ order: view, totalDisplay: formatMoney(view.totalCents) }} />
    </div>
  );
}
