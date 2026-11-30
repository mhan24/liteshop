"use client";

import Link from "next/link";
import { useState } from "react";
import { useCart } from "./cart";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/input";
import { formatMoney } from "@/lib/money";
import type { SkuView } from "@/server/catalog";

export function AddToCart({ slug, name, skus }: { slug: string; name: string; skus: SkuView[] }) {
  const { add, items } = useCart();
  const firstSku = skus.find((sku) => sku.stock > 0) ?? skus[0];
  const [skuId, setSkuId] = useState(firstSku?.id);
  const [quantity, setQuantity] = useState(1);
  const [addedSkuId, setAddedSkuId] = useState<number>();
  const sku = skus.find((row) => row.id === skuId) ?? firstSku;
  if (!sku) return <p className="text-sm text-muted">暂无在售规格</p>;
  const inCart = items.find(item => item.skuId === sku.id)?.quantity ?? 0;
  const max = Math.max(0, Math.min(sku.stock, 99) - inCart);

  function selectSku(id: number) {
    setSkuId(id);
    setQuantity(1);
    setAddedSkuId(undefined);
  }
  if (skuId !== sku.id) selectSku(sku.id);
  else if (max > 0 && quantity > max) {
    setQuantity(max);
    setAddedSkuId(undefined);
  }
  return (
    <div className="space-y-5">
      <div aria-live="polite">
        <p className="text-sm text-muted">规格单价</p>
        <p className="counter-amount mt-1">{formatMoney(sku.priceCents)}</p>
      </div>
      <div>
        {skus.length <= 5 ? (
          <fieldset>
            <legend className="text-sm font-medium">商品规格</legend>
            <div className="counter-choices">
              {skus.map((option) => (
                <label className="counter-choice" key={option.id}>
                  <input
                    type="radio"
                    name="buy-sku"
                    value={option.id}
                    checked={option.id === skuId}
                    onChange={() => selectSku(option.id)}
                  />
                  <span>
                    {option.name}
                    <small>
                      {option.fulfillmentType === "auto" ? "自动发卡" : "人工交付"}
                      {option.stock === 0 && " · 缺货"}
                    </small>
                  </span>
                  <span className="data text-sm">{formatMoney(option.priceCents)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : (
          <>
            <Label htmlFor="buy-sku">商品规格</Label>
            <Select id="buy-sku" value={skuId} onChange={(event) => selectSku(Number(event.target.value))}>
              {skus.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name} · {formatMoney(option.priceCents)}
                  {option.stock === 0 ? " · 缺货" : ""}
                </option>
              ))}
            </Select>
          </>
        )}
        <p className="text-xs text-muted">
          {sku.fulfillmentType === "manual" ? "人工交付" : "自动发卡"} · 可售{" "}
          <span className="data">{sku.stock}</span> 件
          {inCart > 0 && <> · 购物车已有 <span className="data">{inCart}</span> 件</>}
        </p>
      </div>
      <div className="flex items-center gap-3">
        <Input
          type="number"
          min={1}
          max={max}
          disabled={!max}
          value={quantity}
          onChange={(e) => setQuantity(Math.min(max, Math.max(1, Math.trunc(Number(e.target.value)) || 1)))}
          aria-label="购买数量"
          className="data w-20"
        />
        <Button
          type="button"
          disabled={!max}
          className="flex-1"
          onClick={async () => {
            await add(
              {
                skuId: sku.id,
                stock: sku.stock,
                skuName: sku.name,
                inputFields: sku.inputFields,
                fulfillmentType: sku.fulfillmentType,
                slug,
                name,
                priceCents: sku.priceCents,
              },
              quantity
            );
            setAddedSkuId(sku.id);
          }}
        >
          {sku.stock === 0 ? "暂时缺货" : addedSkuId === sku.id ? "已加入购物车" : max === 0 ? "已达可购数量" : "加入购物车"}
        </Button>
      </div>
      <Link
        href="/cart"
        className="inline-flex h-10 w-full items-center justify-center rounded-sm border border-line text-sm hover:bg-surface-2"
      >
        去购物车结算
      </Link>
    </div>
  );
}
