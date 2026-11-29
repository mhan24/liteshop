import { CounterPage, CounterHeader } from "@/components/shop/counter";
import type { Metadata } from "next";
import { CartList } from "@/components/shop/cart-list";

export const metadata: Metadata = {
  title: "购物车",
  robots: { index: false, follow: false },
};

export default function CartPage() {
  return (
    <CounterPage>
      <CounterHeader title="购物车" back="继续选购" href="/" />
      <CartList />
    </CounterPage>
  );
}
