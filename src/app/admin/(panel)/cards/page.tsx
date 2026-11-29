import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { cardBatches, cards, products, skus } from "@/db/schema";
import { getConfig } from "@/server/settings";
import { requireAdminPageSession } from "@/server/admin-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/input";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { AdminForm } from "@/components/admin/admin-form";
import { deleteCardAction, importCardsAction } from "@/actions/admin";

export const dynamic = "force-dynamic";

const CARD_STATUS = { available: "可售", reserved: "已锁定（待支付）", sold: "已售" } as const;

export default async function AdminCardsPage() {
  const { csrf } = await requireAdminPageSession();
  const [skuRows, recent, threshold, counts, batches] = await Promise.all([
    db.select({ id: skus.id, productName: products.name, name: skus.name, status: skus.status, productStatus: products.status })
      .from(skus).innerJoin(products, eq(skus.productId, products.id))
      .where(eq(skus.fulfillmentType, "auto")).orderBy(asc(products.id), asc(skus.id)),
    db.select({ card: cards, label: cardBatches.label }).from(cards)
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id)).orderBy(desc(cards.id)).limit(100),
    getConfig().then((c) => c.lowStockThreshold),
    db.select({ skuId: cards.skuId, status: cards.status, n: sql<number>`count(*)::int` })
      .from(cards).groupBy(cards.skuId, cards.status),
    db.select({ id: cardBatches.id, label: cardBatches.label, skuId: cardBatches.skuId, createdAt: cardBatches.createdAt,
      available: sql<number>`count(*) filter (where ${cards.status} = 'available')::int`,
      reserved: sql<number>`count(*) filter (where ${cards.status} = 'reserved')::int`,
      sold: sql<number>`count(*) filter (where ${cards.status} = 'sold')::int` })
      .from(cardBatches).leftJoin(cards, eq(cards.batchId, cardBatches.id))
      .groupBy(cardBatches.id).orderBy(desc(cardBatches.id)).limit(100),
  ]);
  const nameOf = new Map(skuRows.map((s) => [s.id, `${s.productName} · ${s.name}`]));
  const stockOf = (skuId: number, status: string) =>
    counts.find((c) => c.skuId === skuId && c.status === status)?.n ?? 0;

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">卡密库存</h1>

      <Card>
        <CardHeader>
          <CardTitle>导入卡密（每行一条，重复内容自动跳过）</CardTitle>
        </CardHeader>
        <CardContent>
          {skuRows.length === 0 ? (
            <p className="text-sm text-muted">请先在「商品」中创建自动发卡规格。</p>
          ) : (
            <AdminForm action={importCardsAction} csrf={csrf} submitLabel="导入" className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="card-product">商品规格</Label>
                <Select id="card-product" name="skuId" required>
                  {skuRows.map((p) => (
                    <option key={p.id} value={p.id}>
                      {nameOf.get(p.id)}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="card-batch">批次名称</Label>
                <Input id="card-batch" name="label" maxLength={100} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="card-content">卡密内容</Label>
                <Textarea
                  id="card-content"
                  name="content"
                  rows={8}
                  required
                  placeholder={"CARD-AAAA-BBBB\nCARD-CCCC-DDDD"}
                />
              </div>
            </AdminForm>
          )}
        </CardContent>
      </Card>

      <section className="space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold">各规格库存</h2>
          <span className="text-xs text-faint">
            可售低于 <span className="data text-muted">{threshold}</span> 张时标记为待补货（可在「设置」中调整阈值）
          </span>
        </div>
        <div className="overflow-x-auto rounded-md border border-line bg-surface">
          <table className="data-table">
            <thead>
              <tr>
                <th>商品</th>
                <th style={{ textAlign: "right" }}>可售</th>
                <th style={{ textAlign: "right" }}>已锁定</th>
                <th style={{ textAlign: "right" }}>已售</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {skuRows.map((p) => {
                const available = stockOf(p.id, "available");
                return (
                  <tr key={p.id}>
                    <td>
                      {nameOf.get(p.id)}
                      {(p.status === "off" || p.productStatus === "off") ? <span className="ml-2 text-xs text-faint">已下架</span> : null}
                    </td>
                    <td className="data text-right">{available}</td>
                    <td className="data text-right text-muted">{stockOf(p.id, "reserved")}</td>
                    <td className="data text-right text-muted">{stockOf(p.id, "sold")}</td>
                    <td>
                      {available === 0 ? (
                        <Badge tone="red">缺货</Badge>
                      ) : available < threshold ? (
                        <Badge tone="yellow">待补货</Badge>
                      ) : (
                        <Badge tone="green">充足</Badge>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">最近导入的批次</h2>
        <div className="overflow-x-auto rounded-md border border-line bg-surface"><table className="data-table">
          <thead><tr><th>批次</th><th>规格</th><th>导入时间</th><th>可售</th><th>已锁定</th><th>已售</th></tr></thead>
          <tbody>{batches.map((b) => <tr key={b.id}>
            <td>{b.label} <span className="data text-faint">#{b.id}</span></td><td>{nameOf.get(b.skuId)}</td><td className="data">{b.createdAt.toLocaleString("zh-CN")}</td>
            <td className="data">{b.available}</td><td className="data">{b.reserved}</td><td className="data">{b.sold}</td>
          </tr>)}</tbody>
        </table></div>
      </section>
      <section className="space-y-3">
        <h2 className="text-sm font-semibold">最近 100 条卡密</h2>
        <ul className="divide-y divide-line rounded-md border border-line bg-surface">
          {recent.length === 0 ? (
            <li className="p-4 text-sm text-muted">暂无卡密</li>
          ) : (
            recent.map(({card: c, label}) => (
              <li key={c.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                <div className="min-w-0">
                  <p className="data truncate text-xs text-fg">{c.content}</p>
                  <p className="text-xs text-muted">
                    {nameOf.get(c.skuId)} · {label} · {CARD_STATUS[c.status]}
                    {c.soldAt ? ` · ${c.soldAt.toLocaleString("zh-CN")}` : ""}
                  </p>
                </div>
                {c.status === "available" ? (
                  <AdminForm action={deleteCardAction} csrf={csrf} submitLabel="删除" variant="danger" inline confirmText="确认删除这条可售卡密？此操作不可恢复。">
                    <input type="hidden" name="id" value={c.id} />
                  </AdminForm>
                ) : null}
              </li>
            ))
          )}
        </ul>
      </section>
    </div>
  );
}
