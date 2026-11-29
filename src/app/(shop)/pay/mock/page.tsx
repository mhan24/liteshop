import { CounterHeader, CounterPage } from "@/components/shop/counter";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { env } from "@/lib/env";
import { mockPayAction } from "@/actions/shop";

export const metadata: Metadata = { robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

/** 本地模拟收银台（仅 PAYMENT_DRIVER=mock） */
export default async function MockPayPage({
  searchParams,
}: {
  searchParams: Promise<{ order_no?: string; ref?: string }>;
}) {
  if (env.PAYMENT_DRIVER !== "mock") notFound();
  const { order_no: orderNo, ref } = await searchParams;
  if (!orderNo || !ref) notFound();

  return (
    <CounterPage>
      <div className="counter-desk">
        <CounterHeader title="模拟收银台">
          <p>开发环境中的测试付款。确认后将模拟支付成功通知，并返回订单交付状态。</p>
        </CounterHeader>
        <form action={mockPayAction} className="counter-stub counter-summary">
          <div>
            <p className="text-sm text-muted">订单号</p>
            <p className="data">{orderNo}</p>
          </div>
          <input type="hidden" name="orderNo" value={orderNo} />
          <input type="hidden" name="ref" value={ref} />
          <input type="hidden" name="status" value="2" />
          <button type="submit" className="counter-primary">
            模拟支付成功
          </button>
        </form>
      </div>
    </CounterPage>
  );
}
