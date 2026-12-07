import {
  Badge, Button, Card, CardContent, EmptyState, Field, Money, OrderTime, PageHeader, Pagination, Tabs, TabsContent, TabsList, TabsTrigger, Textarea, unwrap,
} from "@liteshop/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ClipboardCheck, LifeBuoy } from "lucide-react";
import { useState } from "react";
import { FormDialog, InputValues, QueryState, SecretBlock, useAct } from "../components/common";
import { api, PAGE_SIZE, type WorkbenchCase } from "../lib/api";
import type { Schemas } from "@liteshop/shared";
import { FulfillDialog } from "./orders";

export interface WorkbenchSearch {
  tab?: "manual" | "cases";
  status?: "open" | "closed";
}

export function parseWorkbenchSearch(raw: Record<string, unknown>): WorkbenchSearch {
  return {
    tab: raw.tab === "cases" ? "cases" : raw.tab === "manual" ? "manual" : undefined,
    status: raw.status === "closed" ? "closed" : raw.status === "open" ? "open" : undefined,
  };
}

const route = getRouteApi("/workbench");

export function WorkbenchPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const tab = search.tab ?? "manual";
  return (
    <div className="space-y-6">
      <PageHeader title="待办工作台" desc="需要人工完成的交付，以及买家提交的售后申请。" />
      <Tabs value={tab} onValueChange={(next) => void navigate({ search: { tab: next as "manual" | "cases" }, replace: true })}>
        <TabsList>
          <TabsTrigger value="manual">人工交付</TabsTrigger>
          <TabsTrigger value="cases">售后工单</TabsTrigger>
        </TabsList>
        <TabsContent value="manual"><ManualQueue /></TabsContent>
        <TabsContent value="cases">
          <Cases status={search.status ?? "open"} onStatus={(status) => void navigate({ search: { tab: "cases", status }, replace: true })} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ---- 人工交付队列 ----

type QueueItem = Schemas["ManualQueueItemDTO"];

function ManualQueue() {
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<QueueItem | null>(null);
  const queue = useQuery({
    queryKey: ["manual-queue", page] as const,
    queryFn: () => unwrap(api.GET("/api/admin/manual-queue", { params: { query: { page, pageSize: PAGE_SIZE } } })),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  return (
    <QueryState query={queue}>
      {(data) => {
        const items = data.items ?? [];
        if (items.length === 0) {
          return <Card><EmptyState icon={<ClipboardCheck />} title="没有待交付的订单" description="买家付款购买人工交付的商品后，会出现在这里。" /></Card>;
        }
        return (
          <div className="space-y-4">
            {items.map((item) => (
              <Card key={item.itemId}>
                <CardContent className="space-y-3 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">{item.productName} · {item.skuName} × {item.quantity}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        <Link to="/orders/$orderNo" params={{ orderNo: item.orderNo }} className="font-mono-num text-primary no-underline hover:underline">{item.orderNo}</Link>
                        {" · "}{item.email} · 付款于 <OrderTime value={item.paidAt} />
                      </p>
                    </div>
                    <div className="flex items-center gap-3">
                      <Money cents={item.lineTotalCents} className="text-sm font-semibold" />
                      <Button size="sm" onClick={() => setTarget(item)}>填写交付内容</Button>
                    </div>
                  </div>
                  <InputValues values={item.inputValues} />
                </CardContent>
              </Card>
            ))}
            <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onPageChange={setPage} disabled={queue.isFetching} />
            {target && (
              <FulfillDialog orderNo={target.orderNo} email={target.email} onClose={() => setTarget(null)}
                item={{ id: target.itemId, productName: target.productName, skuName: target.skuName, quantity: target.quantity }} />
            )}
          </div>
        );
      }}
    </QueryState>
  );
}

// ---- 售后工单 ----

type CaseAction = { kind: "reply" | "supplement" | "close"; target: WorkbenchCase } | null;

const EVENT_LABEL: Record<string, string> = { reply: "回复", supplement: "补发", close: "结案" };

function Cases({ status, onStatus }: { status: "open" | "closed"; onStatus: (status: "open" | "closed") => void }) {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState<CaseAction>(null);
  const cases = useQuery({
    queryKey: ["cases", status, page] as const,
    queryFn: () => unwrap(api.GET("/api/admin/cases", { params: { query: { page, pageSize: PAGE_SIZE, status } } })),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        {(["open", "closed"] as const).map((s) => (
          <Button key={s} size="sm" variant={s === status ? "secondary" : "ghost"} aria-pressed={s === status} onClick={() => { setPage(1); onStatus(s); }}>
            {s === "open" ? "处理中" : "已结案"}
          </Button>
        ))}
      </div>
      <QueryState query={cases}>
        {(data) => {
          const items = data.items ?? [];
          if (items.length === 0) {
            return <Card><EmptyState icon={<LifeBuoy />} title={status === "open" ? "没有待处理的售后" : "没有已结案的售后"} description="买家在订单页提交的售后申请会显示在这里。" /></Card>;
          }
          return (
            <>
              {items.map((c) => <CaseCard key={c.id} supportCase={c} onAction={(kind) => setAction({ kind, target: c })} />)}
              <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onPageChange={setPage} disabled={cases.isFetching} />
            </>
          );
        }}
      </QueryState>
      {action && <CaseActionDialog action={action} onClose={() => setAction(null)} />}
    </div>
  );
}

function CaseCard({ supportCase: c, onAction }: { supportCase: WorkbenchCase; onAction: (kind: "reply" | "supplement" | "close") => void }) {
  const refunded = (c.refunds ?? []).reduce((sum, r) => sum + r.amountCents, 0);
  return (
    <Card>
      <CardContent className="space-y-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">
              工单 #{c.id} · {c.productName} · {c.skuName} × {c.quantity}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              <Link to="/orders/$orderNo" params={{ orderNo: c.orderNo }} className="font-mono-num text-primary no-underline hover:underline">{c.orderNo}</Link>
              {" · "}{c.email} · <Money cents={c.lineTotalCents} /> · 提交于 <OrderTime value={c.createdAt} />
            </p>
          </div>
          <div className="flex items-center gap-2">
            {refunded > 0 && <Badge variant="info">已退 <Money cents={refunded} /></Badge>}
            <Badge variant={c.status === "open" ? "warning" : "secondary"}>{c.status === "open" ? "处理中" : "已结案"}</Badge>
          </div>
        </div>
        <p className="rounded-lg bg-muted/50 px-3.5 py-2.5 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">{c.reason}</p>
        {(c.events ?? []).map((e, i) => (
          <div key={i} className="space-y-1.5 border-l-2 border-border pl-3.5 text-xs">
            <p className="text-muted-foreground">{EVENT_LABEL[e.action] ?? e.action} · {e.actorName || "—"} · <OrderTime value={e.createdAt} /></p>
            <p className="leading-relaxed break-words whitespace-pre-wrap text-foreground">{e.message}</p>
            {e.content && <SecretBlock label="补发内容" content={e.content} />}
          </div>
        ))}
        {c.status === "open" && (
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" variant="outline" onClick={() => onAction("reply")}>回复买家</Button>
            {c.delivered && <Button size="sm" variant="outline" onClick={() => onAction("supplement")}>补发</Button>}
            <Button size="sm" onClick={() => onAction("close")}>结案</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CaseActionDialog({ action, onClose }: { action: NonNullable<CaseAction>; onClose: () => void }) {
  const { kind, target } = action;
  const [message, setMessage] = useState("");
  const [content, setContent] = useState("");
  const path = { id: target.id };
  const version = target.version;
  const act = useAct(
    () => {
      const text = message.trim();
      if (kind === "reply") return unwrap(api.POST("/api/admin/cases/{id}/reply", { params: { path }, body: { message: text, version } }));
      if (kind === "supplement") return unwrap(api.POST("/api/admin/cases/{id}/supplement", { params: { path }, body: { message: text, content: content.trim(), version } }));
      return unwrap(api.POST("/api/admin/cases/{id}/close", { params: { path }, body: { resolution: text, version } }));
    },
    { success: kind === "reply" ? "已回复" : kind === "supplement" ? "已补发" : "工单已结案", onDone: onClose, silentError: true },
  );
  const title = kind === "reply" ? "回复买家" : kind === "supplement" ? "补发" : "结案";
  return (
    <FormDialog open onClose={onClose} title={`${title} · 工单 #${target.id}`} pending={act.isPending} error={act.error} submitLabel={title} onSubmit={() => act.mutate()}
      description={kind === "supplement" ? "补发内容加密保存，买家在订单页查看；不会另发邮件。" : kind === "close" ? "结案后买家可以对同一商品再次申请售后。" : "买家在订单页看到你的回复。"}>
      {kind === "supplement" && (
        <Field label="补发内容" required hint="例如替换的卡密。">
          <Textarea required rows={4} maxLength={20000} value={content} onChange={(e) => setContent(e.target.value)} className="font-mono-num" />
        </Field>
      )}
      <Field label={kind === "close" ? "处理结论" : "给买家的说明"} required>
        <Textarea required rows={3} maxLength={1000} value={message} onChange={(e) => setMessage(e.target.value)} />
      </Field>
    </FormDialog>
  );
}
