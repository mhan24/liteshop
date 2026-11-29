"use client";

import Link from "next/link";
import { useState } from "react";
import { useCart } from "./cart";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/input";
import { formatMoney } from "@/lib/money";
import type { SkuView } from "@/server/catalog";

export function AddToCart({ slug, name, skus }: { slug: string; name: string; skus: SkuView[] }) {
  const { add } = useCart();
  const [skuId, setSkuId] = useState((skus.find((sku) => sku.stock > 0) ?? skus[0])?.id);
  const [quantity, setQuantity] = useState(1);
  const [added, setAdded] = useState(false);
  const sku = skus.find((row) => row.id === skuId);
  if (!sku) return <p className="text-sm text-muted">暂无在售规格</p>;
  const max = Math.min(sku.stock, 99);

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="buy-sku">商品规格</Label>
        <Select id="buy-sku" value={skuId} onChange={(event) => {
          setSkuId(Number(event.target.value));
          setQuantity(1);
          setAdded(false);
        }}>
          {skus.map((option) => <option key={option.id} value={option.id}>{option.name} · {formatMoney(option.priceCents)}{option.stock === 0 ? " · 缺货" : ""}</option>)}
        </Select>
      </div>
      <div aria-live="polite">
        <p className="data text-3xl font-semibold">{formatMoney(sku.priceCents)}</p>
        <p className="mt-1 text-xs text-muted">{sku.fulfillmentType === "manual" ? "人工交付" : "自动发卡"} · 可售 <span className="data">{sku.stock}</span> 件</p>
      </div>
      <div className="flex items-center gap-3">
        <Input type="number" min={1} max={max} disabled={!max} value={quantity}
          onChange={(e) => setQuantity(Math.min(max, Math.max(1, Math.trunc(Number(e.target.value)) || 1)))}
          aria-label="购买数量" className="w-24" />
        <Button type="button" disabled={!max} className="flex-1" onClick={() => {
          add({ skuId: sku.id, skuName: sku.name, inputFields: sku.inputFields, fulfillmentType: sku.fulfillmentType,
            slug, name, priceCents: sku.priceCents, inStock: true }, quantity);
          setAdded(true);
        }}>{max === 0 ? "暂时缺货" : added ? "已加入购物车" : "加入购物车"}</Button>
      </div>
      <Link href="/cart" className="inline-flex h-10 w-full items-center justify-center rounded-sm border border-line text-sm hover:bg-surface-2">
        去购物车结算
      </Link>
    </div>
  );
}
