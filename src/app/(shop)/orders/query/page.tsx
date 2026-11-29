import { CounterPage } from "@/components/shop/counter";
import type { Metadata } from "next";
import { OrderQueryClient } from "@/components/shop/order-query-client";
import { getTurnstileClientConfig } from "@/server/settings";

export const metadata: Metadata = {
  title: "订单查询",
  description: "凭订单号、下单邮箱和查单密码查询交付内容和售后进度。",
  robots: { index: false, follow: false },
};

// 人机验证开关读自数据库：不能静态预渲染
export const dynamic = "force-dynamic";

export default async function OrderQueryPage() {
  const human = await getTurnstileClientConfig();
  return (
    <CounterPage>
      <OrderQueryClient human={human} />
    </CounterPage>
  );
}
