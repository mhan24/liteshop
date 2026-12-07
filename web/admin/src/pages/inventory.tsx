import {
  Badge, Button, Card, CardContent, ConfirmDialog, CopyButton, EmptyState, Field, Input, Notice, OrderTime, PageHeader, Pagination, Select,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsContent, TabsList, TabsTrigger, Textarea, unwrap,
} from "@liteshop/shared";
import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Boxes, Eye, EyeOff, Trash2, Upload } from "lucide-react";
import { useState } from "react";
import { FormDialog, QueryState, useAct } from "../components/common";
import { api, PAGE_SIZE } from "../lib/api";
import type { Schemas } from "@liteshop/shared";

type CardStatus = Schemas["CardDTO"]["status"];

const stockQuery = queryOptions({
  queryKey: ["card-stock"] as const,
  queryFn: async () => (await unwrap(api.GET("/api/admin/cards/stock"))).items ?? [],
});

const CARD_STATUS: Record<CardStatus, { label: string; variant: "success" | "info" | "secondary" }> = {
  available: { label: "可售", variant: "success" },
  reserved: { label: "已锁定", variant: "info" },
  sold: { label: "已售", variant: "secondary" },
};

/** 遮罩卡密：只保留首尾少量字符。 */
export function maskCard(content: string): string {
  const chars = [...content];
  if (chars.length <= 8) return "•".repeat(chars.length);
  return `${chars.slice(0, 4).join("")}${"•".repeat(Math.min(12, chars.length - 6))}${chars.slice(-2).join("")}`;
}

/** 导入前的本地预览：有效行数与输入内部的重复行数（与服务端一样按去掉首尾空白后的整行比较）。 */
export function previewImport(text: string): { lines: number; duplicates: number } {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return { lines: lines.length, duplicates: lines.length - new Set(lines).size };
}

export function InventoryPage() {
  const [tab, setTab] = useState("stock");
  // 从库存概览或批次跳到卡密列表时带上筛选条件。
  const [cardFilter, setCardFilter] = useState<{ skuId: string; batchId: string; status: "" | CardStatus }>({ skuId: "", batchId: "", status: "" });
  const showCards = (patch: Partial<typeof cardFilter>) => {
    setCardFilter({ skuId: "", batchId: "", status: "", ...patch });
    setTab("cards");
  };
  return (
    <div className="space-y-6">
      <PageHeader title="卡密库存" desc="自动发卡规格的库存。卡密加密保存，同一规格内自动去重。" />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="stock">库存概览</TabsTrigger>
          <TabsTrigger value="batches">导入批次</TabsTrigger>
          <TabsTrigger value="cards">卡密明细</TabsTrigger>
        </TabsList>
        <TabsContent value="stock"><StockOverview onShowCards={(skuId) => showCards({ skuId: String(skuId) })} /></TabsContent>
        <TabsContent value="batches"><Batches onShowCards={(skuId, batchId) => showCards({ skuId: String(skuId), batchId: String(batchId) })} /></TabsContent>
        <TabsContent value="cards"><Cards filter={cardFilter} onFilter={setCardFilter} /></TabsContent>
      </Tabs>
    </div>
  );
}

function StockOverview({ onShowCards }: { onShowCards: (skuId: number) => void }) {
  const stock = useQuery(stockQuery);
  const [importing, setImporting] = useState<{ skuId: number; label: string } | null>(null);
  return (
    <QueryState query={stock}>
      {(items) => (
        <Card>
          <CardContent className="p-0">
            {items.length === 0 ? (
              <EmptyState icon={<Boxes />} title="还没有自动发卡的规格" description="在商品管理里添加「自动发卡」规格后，就可以在这里导入卡密。" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>规格</TableHead>
                      <TableHead className="text-right">可售</TableHead>
                      <TableHead className="text-right">已锁定</TableHead>
                      <TableHead className="text-right">已售</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {items.map((s) => (
                      <TableRow key={s.skuId}>
                        <TableCell>
                          <Link to="/products/$id" params={{ id: String(s.productId) }} className="text-sm font-semibold text-primary no-underline hover:underline">{s.productName}</Link>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {s.skuName} · <span className="font-mono-num">{s.skuCode}</span>
                            {(s.productStatus === "off" || s.skuStatus === "off") && <Badge variant="secondary" className="ml-2">已下架</Badge>}
                          </p>
                        </TableCell>
                        <TableCell className="text-right">
                          <span className="font-mono-num text-sm font-semibold">{s.available}</span>
                          {s.available === 0 && <Badge variant="destructive" className="ml-2">售罄</Badge>}
                        </TableCell>
                        <TableCell className="font-mono-num text-right text-sm text-muted-foreground">{s.reserved}</TableCell>
                        <TableCell className="font-mono-num text-right text-sm text-muted-foreground">{s.sold}</TableCell>
                        <TableCell className="text-right whitespace-nowrap">
                          <Button variant="ghost" size="xs" onClick={() => onShowCards(s.skuId)}><Eye className="h-3.5 w-3.5" />明细</Button>
                          <Button variant="outline" size="xs" onClick={() => setImporting({ skuId: s.skuId, label: `${s.productName} · ${s.skuName}` })}>
                            <Upload className="h-3.5 w-3.5" />导入卡密
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
          {importing && <ImportCardsDialog skuId={importing.skuId} skuLabel={importing.label} onClose={() => setImporting(null)} />}
        </Card>
      )}
    </QueryState>
  );
}

/** 导入卡密：商品详情页与库存页共用。 */
export function ImportCardsDialog({ skuId, skuLabel, onClose }: { skuId: number; skuLabel: string; onClose: () => void }) {
  const [label, setLabel] = useState("");
  const [cards, setCards] = useState("");
  const [result, setResult] = useState<Schemas["ImportCardsResponse"] | null>(null);
  const { lines, duplicates } = previewImport(cards);
  const act = useAct(
    () => unwrap(api.POST("/api/admin/skus/{id}/cards", { params: { path: { id: skuId } }, body: { label: label.trim(), cards } })),
    { silentError: true, onDone: (data) => { setResult(data); setCards(""); } },
  );
  return (
    <FormDialog open wide onClose={onClose} title="导入卡密" description={skuLabel} pending={act.isPending} error={act.error} submitLabel={`导入 ${lines} 张`}
      onSubmit={() => { if (lines > 0) act.mutate(); }}>
      {result && (
        <Notice tone="info">
          成功导入 {result.imported} 张
          {result.duplicatesInInput > 0 && `，输入中重复 ${result.duplicatesInInput} 张已跳过`}
          {result.alreadyExists > 0 && `，库中已存在 ${result.alreadyExists} 张已跳过`}。
        </Notice>
      )}
      <Field label="批次名称" required hint="便于日后追溯来源，例如「6 月进货」。">
        <Input required maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />
      </Field>
      <Field label="卡密" required
        hint={lines > 0 ? `共 ${lines} 行${duplicates > 0 ? `，其中 ${duplicates} 行与前面重复，导入时会跳过` : ""}。库中已有的卡密也会自动跳过。` : "每行一张，最多 10000 行。一张卡密包含多段信息时写在同一行。"}>
        <Textarea required rows={10} value={cards} onChange={(e) => setCards(e.target.value)} spellCheck={false} className="font-mono-num" />
      </Field>
    </FormDialog>
  );
}

function Batches({ onShowCards }: { onShowCards: (skuId: number, batchId: number) => void }) {
  const [page, setPage] = useState(1);
  const batches = useQuery({
    queryKey: ["card-batches", page] as const,
    queryFn: () => unwrap(api.GET("/api/admin/cards/batches", { params: { query: { page, pageSize: PAGE_SIZE } } })),
    placeholderData: keepPreviousData,
  });
  return (
    <QueryState query={batches}>
      {(data) => {
        const items = data.items ?? [];
        return (
          <div className="space-y-4">
            <Card>
              <CardContent className="p-0">
                {items.length === 0 ? (
                  <EmptyState icon={<Upload />} title="还没有导入记录" />
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>批次</TableHead><TableHead>规格</TableHead><TableHead className="text-right">导入</TableHead>
                          <TableHead className="text-right">可售</TableHead><TableHead className="text-right">已锁定</TableHead><TableHead className="text-right">已售</TableHead>
                          <TableHead>导入时间</TableHead><TableHead />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {items.map((b) => (
                          <TableRow key={b.id}>
                            <TableCell className="text-sm font-medium">{b.label}<span className="font-mono-num ml-1.5 text-[11px] text-muted-foreground">#{b.id}</span></TableCell>
                            <TableCell className="text-xs">{b.productName} · {b.skuName}</TableCell>
                            <TableCell className="font-mono-num text-right text-sm">{b.imported}</TableCell>
                            <TableCell className="font-mono-num text-right text-sm">{b.available}</TableCell>
                            <TableCell className="font-mono-num text-right text-sm text-muted-foreground">{b.reserved}</TableCell>
                            <TableCell className="font-mono-num text-right text-sm text-muted-foreground">{b.sold}</TableCell>
                            <TableCell className="text-xs whitespace-nowrap text-muted-foreground"><OrderTime value={b.createdAt} /></TableCell>
                            <TableCell className="text-right"><Button variant="ghost" size="xs" onClick={() => onShowCards(b.skuId, b.id)}><Eye className="h-3.5 w-3.5" />明细</Button></TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
            <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onPageChange={setPage} disabled={batches.isFetching} />
          </div>
        );
      }}
    </QueryState>
  );
}

interface CardFilter {
  skuId: string;
  batchId: string;
  status: "" | CardStatus;
}

function Cards({ filter, onFilter }: { filter: CardFilter; onFilter: (filter: CardFilter) => void }) {
  const stock = useQuery(stockQuery);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirming, setConfirming] = useState(false);
  // 卡密默认遮罩显示，避免旁人或截屏看到完整内容；复制不受影响。
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const setFilter = (patch: Partial<CardFilter>) => {
    setPage(1);
    setSelected(new Set());
    onFilter({ ...filter, ...patch });
  };
  const cards = useQuery({
    queryKey: ["cards", filter, page] as const,
    queryFn: () =>
      unwrap(api.GET("/api/admin/cards", {
        params: { query: { page, pageSize: PAGE_SIZE, skuId: filter.skuId ? Number(filter.skuId) : undefined, batchId: filter.batchId ? Number(filter.batchId) : undefined, status: filter.status || undefined } },
      })),
    placeholderData: keepPreviousData,
  });
  const remove = useAct(
    () => unwrap(api.POST("/api/admin/cards/delete", { body: { ids: [...selected] } })),
    {
      success: (d) => (d.deleted === selected.size ? `已删除 ${d.deleted} 张卡密` : `已删除 ${d.deleted} 张；其余已被锁定或售出，未删除`),
      onDone: () => { setConfirming(false); setSelected(new Set()); },
    },
  );
  const items = cards.data?.items ?? [];
  const deletable = items.filter((c) => c.status === "available");
  const allSelected = deletable.length > 0 && deletable.every((c) => selected.has(c.id));
  const toggle = (id: number) => setSelected((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 p-4">
          <Select aria-label="规格" value={filter.skuId} onChange={(e) => setFilter({ skuId: e.target.value, batchId: "" })} className="w-64">
            <option value="">全部规格</option>
            {(stock.data ?? []).map((s) => <option key={s.skuId} value={s.skuId}>{s.productName} · {s.skuName}</option>)}
          </Select>
          <Select aria-label="状态" value={filter.status} onChange={(e) => setFilter({ status: e.target.value as "" | CardStatus })} className="w-32">
            <option value="">全部状态</option>
            <option value="available">可售</option>
            <option value="reserved">已锁定</option>
            <option value="sold">已售</option>
          </Select>
          {filter.batchId && (
            <Badge variant="info" className="h-9 px-3">
              批次 #{filter.batchId}
              <button type="button" className="ml-1.5 cursor-pointer" aria-label="清除批次筛选" onClick={() => setFilter({ batchId: "" })}>×</button>
            </Badge>
          )}
          <div className="flex-1" />
          <Button variant="destructive" disabled={selected.size === 0} onClick={() => setConfirming(true)}>
            <Trash2 className="h-4 w-4" />删除所选{selected.size > 0 && `（${selected.size}）`}
          </Button>
        </CardContent>
      </Card>

      <QueryState query={cards}>
        {(data) => (
          <>
            <Card>
              <CardContent className="p-0">
                {items.length === 0 ? (
                  <EmptyState icon={<Boxes />} title="没有符合条件的卡密" />
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-10">
                            <input type="checkbox" aria-label="全选本页可售卡密" className="h-4 w-4 cursor-pointer accent-[#635bff]" checked={allSelected} disabled={deletable.length === 0}
                              onChange={() => setSelected(allSelected ? new Set() : new Set(deletable.map((c) => c.id)))} />
                          </TableHead>
                          <TableHead>卡密</TableHead><TableHead>规格 / 批次</TableHead><TableHead>状态</TableHead><TableHead>导入时间</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {items.map((c) => (
                          <TableRow key={c.id}>
                            <TableCell>
                              {c.status === "available" && (
                                <input type="checkbox" aria-label={`选择卡密 #${c.id}`} className="h-4 w-4 cursor-pointer accent-[#635bff]" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-1">
                                <span className="font-mono-num max-w-80 truncate text-xs">{revealed.has(c.id) ? c.content : maskCard(c.content)}</span>
                                <Button variant="ghost" size="icon-sm" aria-label={revealed.has(c.id) ? "隐藏卡密" : "显示卡密"} aria-pressed={revealed.has(c.id)}
                                  onClick={() => setRevealed((prev) => { const next = new Set(prev); if (!next.delete(c.id)) next.add(c.id); return next; })}>
                                  {revealed.has(c.id) ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                                </Button>
                                <CopyButton value={c.content} size="xs" variant="ghost" label="" />
                              </div>
                            </TableCell>
                            <TableCell className="text-xs">{c.skuName}<p className="mt-0.5 text-[11px] text-muted-foreground">{c.batchLabel} #{c.batchId}</p></TableCell>
                            <TableCell>
                              <Badge variant={CARD_STATUS[c.status].variant}>{CARD_STATUS[c.status].label}</Badge>
                              {c.orderNo && (
                                <Link to="/orders/$orderNo" params={{ orderNo: c.orderNo }} className="font-mono-num mt-1 block text-[11px] text-primary no-underline hover:underline">{c.orderNo}</Link>
                              )}
                            </TableCell>
                            <TableCell className="text-xs whitespace-nowrap text-muted-foreground"><OrderTime value={c.createdAt} /></TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
            <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} disabled={cards.isFetching} onPageChange={(next) => { setSelected(new Set()); setPage(next); }} />
          </>
        )}
      </QueryState>
      <ConfirmDialog open={confirming} onOpenChange={() => setConfirming(false)} title={`删除 ${selected.size} 张卡密？`} danger loading={remove.isPending} confirmLabel="删除"
        description="只会删除仍然可售的卡密，删除后无法恢复。已被订单锁定或已售出的卡密会被跳过。" onConfirm={() => remove.mutate()} />
    </div>
  );
}
