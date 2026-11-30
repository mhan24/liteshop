"use client";

import Link from "next/link";
import { useCart } from "./cart";
import { checkoutScope, useHasPendingCheckout } from "@/lib/pending-checkout";
import { EmptyCart } from "./counter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatMoney } from "@/lib/money";

export function CartList({ buyerId }: { buyerId?: number }) {
  const hasPending = useHasPendingCheckout(checkoutScope(buyerId));
  const { items, setQuantity, remove, clear, count } = useCart();
  if (items.length === 0) return <EmptyCart recover={hasPending} />;

  const total = items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  return (
    <div className="counter-ticket">
      <section className="counter-panel">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="counter-heading">选购明细</h2>
          <Button type="button" variant="danger" onClick={() => {
            const confirmText = "清空购物车中的全部商品？";
            if (window.confirm(confirmText)) void clear();
          }}>
            清空购物车
          </Button>
        </div>
        <ul className="counter-order-list">
          {items.map((item) => (
            <li key={item.skuId} className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-auto">
                <Link href={`/products/${item.slug}`} className="font-medium hover:underline">
                  {item.name}
                </Link>
                <p className="text-sm text-muted">
                  {item.skuName} · <span className="data">{formatMoney(item.priceCents)}</span>
                </p>
              </div>
              <div className="flex items-center gap-1">
                <Input
                  type="number"
                  min={1}
                  max={99}
                  value={item.quantity}
                  onChange={(e) => setQuantity(item, Number(e.target.value) || 1)}
                  aria-label={`${item.name} · ${item.skuName} 数量`}
                  className="data w-18"
                />
                <Button type="button" variant="ghost" onClick={() => remove(item)}>
                  移除
                </Button>
              </div>
              <p className="data text-right">{formatMoney(item.priceCents * item.quantity)}</p>
            </li>
          ))}
        </ul>
      </section>
      <aside className="counter-stub counter-summary">
        <h2 className="counter-heading">金额小计</h2>
        <dl className="counter-ledger">
          <div>
            <dt>商品数量</dt>
            <dd className="data">{count}</dd>
          </div>
          <div>
            <dt>币种</dt>
            <dd className="data">USD</dd>
          </div>
        </dl>
        <div>
          <p className="text-sm text-muted">合计</p>
          <p className="counter-amount mt-1">{formatMoney(total)}</p>
        </div>
        <p className="text-xs text-muted">结算时将按商品当前价格核对应付金额。</p>
        <Link href="/checkout" className="counter-primary">
          去结算 <span aria-hidden>→</span>
        </Link>
      </aside>
    </div>
  );
}
