import { DeskHeading } from "@/components/admin/desk-heading";
import { asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import Link from "next/link";
import { db } from "@/db";
import { cardBatches, cards, products, skus } from "@/db/schema";
import { env } from "@/lib/env";
import { getConfig } from "@/server/settings";
import { requireAdminPageSession } from "@/server/admin-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge, Input, Label, Select, Textarea } from "@/components/ui/input";
import { AdminForm } from "@/components/admin/admin-form";
import { deleteCardAction, importCardsAction } from "@/actions/admin";

export const dynamic = "force-dynamic";

const CARD_STATUS = { available: "可售", reserved: "已锁定（待支付）", sold: "已售" } as const;

const PAGE_SIZE = 100;
const stockCounts = {
  available: sql<number>`count(*) filter (where ${cards.status} = 'available')::int`,
  reserved: sql<number>`count(*) filter (where ${cards.status} = 'reserved')::int`,
  sold: sql<number>`count(*) filter (where ${cards.status} = 'sold')::int`,
};

function cardId(value: string | string[] | undefined) {
  if (typeof value !== "string" || !/^[1-9]\d{0,9}$/.test(value)) return undefined;
  const id = Number(value);
  return id <= 2_147_483_647 ? id : undefined;
}

export default async function AdminCardsPage({ searchParams }: {
  searchParams: Promise<{ before?: string | string[]; after?: string | string[] }>;
}) {
  const { csrf } = await requireAdminPageSession();
  const params = await searchParams;
  const before = cardId(params.before);
  const after = before ? undefined : cardId(params.after);
  const [skuRows, pageRows, threshold, batches] = await Promise.all([
    db.select({ id: skus.id, productName: products.name, name: skus.name, status: skus.status, productStatus: products.status, ...stockCounts })
      .from(skus).innerJoin(products, eq(skus.productId, products.id))
      .leftJoin(cards, eq(cards.skuId, skus.id)).where(eq(skus.fulfillmentType, "auto"))
      .groupBy(products.id, skus.id).orderBy(asc(products.id), asc(skus.id)),
    db.select({ card: cards, label: cardBatches.label }).from(cards)
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id))
      .where(before ? lt(cards.id, before) : after ? gt(cards.id, after) : undefined)
      .orderBy(after ? asc(cards.id) : desc(cards.id)).limit(PAGE_SIZE + 1),
    getConfig().then((c) => c.lowStockThreshold),
    db.select({ id: cardBatches.id, label: cardBatches.label, skuId: cardBatches.skuId, createdAt: cardBatches.createdAt, ...stockCounts })
      .from(cardBatches).leftJoin(cards, eq(cards.batchId, cardBatches.id))
      .groupBy(cardBatches.id).orderBy(desc(cardBatches.id)).limit(100),
  ]);
  const visible = pageRows.slice(0, PAGE_SIZE);
  if (after) visible.reverse();
  const hasMore = pageRows.length > PAGE_SIZE;
  const hasNewer = after ? hasMore : Boolean(before);
  const hasOlder = Boolean(after) || hasMore;
  const path = `${env.ADMIN_PATH}/cards`;
  const nameOf = new Map(skuRows.map((s) => [s.id, `${s.productName} · ${s.name}`]));

  return (
    <div className="desk-page">
      <DeskHeading title="卡密库存" />
      <nav className="desk-index" aria-label="库存管理"><a href="#inventory">各规格库存</a><a href="#import">导入卡密</a><a href="#batches">导入批次</a><a href="#keys">卡密明细</a></nav>

      <section className="desk-ledger" id="inventory">
        <div className="desk-section-title">
          <h2 className="text-sm font-semibold">各规格库存</h2>
          <span className="text-xs text-faint">
            可售低于 <span className="data text-muted">{threshold}</span> 张时标记为待补货（可在「设置」中调整阈值）
          </span>
        </div>
        <div className="desk-scroll" role="region" aria-label="各规格库存" tabIndex={0}>
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">商品</th>
                <th scope="col" style={{ textAlign: "right" }}>可售</th>
                <th scope="col" style={{ textAlign: "right" }}>已锁定</th>
                <th scope="col" style={{ textAlign: "right" }}>已售</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              {skuRows.map((p) => {
                const { available, reserved, sold } = p;
                return (
                  <tr key={p.id}>
                    <td>
                      {nameOf.get(p.id)}
                      {(p.status === "off" || p.productStatus === "off") ? <span className="ml-2 text-xs text-faint">已下架</span> : null}
                    </td>
                    <td className="data text-right">{available}</td>
                    <td className="data text-right text-muted">{reserved}</td>
                    <td className="data text-right text-muted">{sold}</td>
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
      <Card className="desk-panel" id="import">
        <CardHeader>
          <CardTitle>导入卡密</CardTitle>
          <p className="text-sm text-muted">每行填写一条卡密，重复内容会自动跳过。</p>
        </CardHeader>
        <CardContent>
          {skuRows.length === 0 ? (
            <p className="text-sm text-muted">请先在「商品」中创建自动发卡规格。</p>
          ) : (
            <AdminForm action={importCardsAction} csrf={csrf} submitLabel="导入" className="grid gap-4 sm:grid-cols-2">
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
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="card-content">卡密内容</Label>
                <Textarea
                  id="card-content"
                  name="content"
                  rows={5}
                  className="data"
                  required
                  placeholder={"CARD-AAAA-BBBB\nCARD-CCCC-DDDD"}
                />
              </div>
            </AdminForm>
          )}
        </CardContent>
      </Card>

      <section className="desk-ledger" id="batches">
        <div className="desk-section-title"><h2>最近导入的批次</h2></div>
        <div className="desk-scroll" role="region" aria-label="最近导入的批次" tabIndex={0}><table className="data-table">
          <thead><tr><th scope="col">批次</th><th scope="col">规格</th><th scope="col">导入时间</th><th scope="col" className="text-right">可售</th><th scope="col" className="text-right">已锁定</th><th scope="col" className="text-right">已售</th></tr></thead>
          <tbody>{batches.map((b) => <tr key={b.id}>
            <td>{b.label} <span className="data text-faint">#{b.id}</span></td><td>{nameOf.get(b.skuId)}</td><td className="data">{b.createdAt.toLocaleString("zh-CN")}</td>
            <td className="data text-right">{b.available}</td><td className="data text-right">{b.reserved}</td><td className="data text-right">{b.sold}</td>
          </tr>)}</tbody>
        </table></div>
      </section>
      <section className="desk-ledger" id="keys">
        <div className="desk-section-title"><h2>卡密明细</h2></div>
        <ul className="divide-y divide-line">
          {visible.length === 0 ? (
            <li className="p-4 text-sm text-muted">{before || after ? "本页暂无卡密" : "暂无卡密"}</li>
          ) : (
            visible.map(({card: c, label}) => (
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
        {(hasNewer || hasOlder) && (
          <nav aria-label="卡密分页" className="desk-pager">
            {visible.length === 0 && <Link href={`${path}#keys`}>返回最新卡密</Link>}
            {hasNewer && visible.length > 0 && <Link href={`${path}?after=${visible[0]!.card.id}#keys`}>上一页</Link>}
            {hasOlder && visible.length > 0 && <Link href={`${path}?before=${visible.at(-1)!.card.id}#keys`}>下一页</Link>}
          </nav>
        )}
      </section>
    </div>
  );
}
