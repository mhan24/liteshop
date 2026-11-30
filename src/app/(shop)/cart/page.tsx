import { CounterPage, CounterHeader } from "@/components/shop/counter";
import type { Metadata } from "next";
import { currentBuyer } from "@/server/buyers";
import { CartList } from "@/components/shop/cart-list";

export const metadata: Metadata = {
  title: "购物车",
  robots: { index: false, follow: false },
};

export default async function CartPage() {
  const buyer = await currentBuyer();
  return (
    <CounterPage>
      <CounterHeader title="购物车" back="继续选购" href="/" />
      <CartList buyerId={buyer?.id} />
    </CounterPage>
  );
}
