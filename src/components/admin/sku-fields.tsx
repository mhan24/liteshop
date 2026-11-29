"use client";

import { useId, useState } from "react";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { formatMinor } from "@/lib/money";
import type { SkuView } from "@/server/catalog";

export function SkuFields({ sku }: { sku?: SkuView }) {
  const id = useId();
  const [type, setType] = useState(sku?.fulfillmentType ?? "auto");
  return <fieldset className="grid gap-3 rounded-sm border border-line p-4 sm:col-span-2 sm:grid-cols-2">
    <legend className="px-2 text-sm font-medium">{sku ? sku.name : "新规格"}</legend>
    {sku && <>
      <input type="hidden" name="skuId" value={sku.id} />
      <input type="hidden" name="editVersion" value={sku.editVersion} />
    </>}
    <div><Label htmlFor={id+"-name"}>规格名称</Label><Input id={id+"-name"} name="skuName" required maxLength={100} defaultValue={sku?.name} /></div>
    <div><Label htmlFor={id+"-code"}>SKU 编码（字母、数字、短横线或下划线）</Label><Input id={id+"-code"} name="code" required maxLength={64} defaultValue={sku?.code} /></div>
    <div>
      <Label htmlFor={id+"-price"}>单价（美元）</Label>
      <Input id={id+"-price"} className="data" name="priceUsd" type="number" inputMode="decimal"
        min="0.01" max="999999.99" step="0.01" placeholder="19.99" required
        defaultValue={sku ? formatMinor(sku.priceCents) : undefined} />
    </div>
    <div><Label htmlFor={id+"-status"}>规格状态</Label><Select id={id+"-status"} name="skuStatus" defaultValue={sku?.status ?? "on"}><option value="on">上架</option><option value="off">下架</option></Select></div>
    <div>
      <Label htmlFor={id+"-type"}>交付方式</Label>
      <Select id={id+"-type"} name={sku ? undefined : "fulfillmentType"} disabled={!!sku} value={type} onChange={(e) => setType(e.target.value as typeof type)}>
        <option value="auto">自动发卡</option><option value="manual">人工交付</option>
      </Select>
      {sku && <input type="hidden" name="fulfillmentType" value={type} />}
    </div>
    {type === "manual" && <>
      <div><Label htmlFor={id+"-stock"}>{sku ? `库存调整量（当前可售 ${sku.stock}）` : "初始可售数量"}</Label>
        <Input id={id+"-stock"} className="data" type="number" name={sku ? "stockDelta" : "manualStock"} min={sku ? -1000000 : 0} max={1000000} defaultValue={0} required />
      </div>
      <div className="sm:col-span-2"><Label htmlFor={id+"-fields"}>交付所需信息（每行一个必填字段，最多 10 项）</Label>
        <Textarea id={id+"-fields"} name="inputFields" rows={2} defaultValue={sku?.inputFields.join("\n")} placeholder="例如：接收服务的账号" />
      </div>
    </>}
  </fieldset>;
}
