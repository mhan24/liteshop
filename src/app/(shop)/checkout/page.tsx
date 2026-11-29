import { CounterPage, CounterHeader } from "@/components/shop/counter";
import type { Metadata } from "next";
import { currentBuyer } from "@/server/buyers";
import { getGatewayStatus } from "@/server/payments";
import { getTurnstileClientConfig } from "@/server/settings";
import { CheckoutClient } from "@/components/shop/checkout-client";

export const metadata: Metadata = {
  title: "结算",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function CheckoutPage() {
  const [gateway, human, buyer] = await Promise.all([
    getGatewayStatus(),
    getTurnstileClientConfig(),
    currentBuyer(),
  ]);
  return (
    <CounterPage>
      <CounterHeader title="订单结算" back="返回购物车" href="/cart" />
      <CheckoutClient human={human} gatewayReady={gateway.ready} buyerEmail={buyer?.email} />
    </CounterPage>
  );
}
