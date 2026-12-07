import {
  Badge, Button, Card, CardContent, CardHeader, CardTitle, ConfirmDialog, CopyButton, Field, Input, Money, Notice, ORDER_STATUS_META, OrderStatusBadge, OrderTime,
  PageHeader, Pagination, Select, Switch, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Textarea, isApiError, unwrap, type OrderStatus,
} from "@liteshop/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ArrowLeft, Mail, RefreshCw, Search } from "lucide-react";
import { useState, type FormEvent } from "react";
import { FormDialog, Info, InputValues, QueryState, SecretBlock, useAct } from "../components/common";
import { api, PAGE_SIZE, parseCents, useIsOwner, type AdminOrder, type OrderItem, type Payment } from "../lib/api";
import { OrderTable } from "./dashboard";

// ---- 列表 ----

export interface OrdersSearch {
  status?: OrderStatus;
  q?: string;
  review?: boolean;
  shortStock?: boolean;
  page?: number;
}

export function parseOrdersSearch(raw: Record<string, unknown>): OrdersSearch {
  const page = Number(raw.page);
  return {
    status: typeof raw.status === "string" && raw.status in ORDER_STATUS_META ? (raw.status as OrderStatus) : undefined,
    q: typeof raw.q === "string" && raw.q ? raw.q.slice(0, 100) : undefined,
    review: raw.review === true || raw.review === "true" ? true : undefined,
    shortStock: raw.shortStock === true || raw.shortStock === "true" ? true : undefined,
    page: Number.isInteger(page) && page > 1 ? page : undefined,
  };
}

const ordersRoute = getRouteApi("/orders");

export function OrdersPage() {
  const search = ordersRoute.useSearch();
  const navigate = ordersRoute.useNavigate();
  const [keyword, setKeyword] = useState(search.q ?? "");
  const page = search.page ?? 1;
  // 改筛选条件时回到第一页。
  const update = (patch: Partial<OrdersSearch>) => void navigate({ search: (prev) => ({ ...prev, page: undefined, ...patch }), replace: true });

  const orders = useQuery({
    queryKey: ["orders", search] as const,
    queryFn: () =>
      unwrap(api.GET("/api/admin/orders", {
        params: { query: { page, pageSize: PAGE_SIZE, status: search.status, q: search.q, review: search.review, shortStock: search.shortStock } },
      })),
    placeholderData: keepPreviousData,
  });

  const onSearch = (event: FormEvent) => {
    event.preventDefault();
    update({ q: keyword.trim() || undefined });
  };

  return (
    <div className="space-y-6">
      <PageHeader title="订单管理" desc="按订单号、邮箱或交易号查找订单，处理待核实与缺货订单。" />
      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 p-4">
          <form onSubmit={onSearch} className="flex min-w-56 flex-1 gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="订单号 / 邮箱 / 交易号" aria-label="搜索订单" maxLength={100} className="pl-9" />
            </div>
            <Button type="submit" variant="outline">搜索</Button>
          </form>
          <Select aria-label="订单状态" value={search.status ?? ""} onChange={(e) => update({ status: (e.target.value || undefined) as OrderStatus | undefined })} className="w-40">
            <option value="">全部状态</option>
            {Object.entries(ORDER_STATUS_META).map(([value, meta]) => <option key={value} value={value}>{meta.label}</option>)}
          </Select>
          <label className="flex h-9 cursor-pointer items-center gap-2 text-xs text-foreground">
            <Switch checked={search.review === true} onCheckedChange={(on) => update({ review: on || undefined })} />
            需人工处理
          </label>
          <label className="flex h-9 cursor-pointer items-center gap-2 text-xs text-foreground">
            <Switch checked={search.shortStock === true} onCheckedChange={(on) => update({ shortStock: on || undefined })} />
            付款后缺货
          </label>
        </CardContent>
      </Card>

      <QueryState query={orders}>
        {(data) => (
          <>
            <Card><CardContent className="p-0"><OrderTable orders={data.items ?? []} /></CardContent></Card>
            <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} disabled={orders.isFetching}
              onPageChange={(next) => void navigate({ search: (prev) => ({ ...prev, page: next > 1 ? next : undefined }) })} />
          </>
        )}
      </QueryState>
    </div>
  );
}

// ---- 详情 ----

const PAYMENT_STATUS: Record<Payment["status"], { label: string; variant: "secondary" | "success" | "warning" | "destructive" | "info" }> = {
  pending: { label: "待支付", variant: "info" },
  confirmed: { label: "已确认", variant: "success" },
  expired: { label: "已失效", variant: "secondary" },
  failed: { label: "失败", variant: "destructive" },
  late: { label: "迟到款", variant: "warning" },
};

export function OrderDetailPage({ orderNo }: { orderNo: string }) {
  const order = useQuery({
    queryKey: ["order", orderNo] as const,
    queryFn: () => unwrap(api.GET("/api/admin/orders/{orderNo}", { params: { path: { orderNo } } })),
    retry: (count, error) => !isApiError(error, "NOT_FOUND") && count < 1,
  });
  return (
    <div className="space-y-6">
      <Link to="/orders" className="inline-flex items-center gap-1 text-xs text-muted-foreground no-underline hover:text-foreground">
        <ArrowLeft className="h-3.5 w-3.5" />
        返回订单列表
      </Link>
      <QueryState query={order}>{(data) => <OrderDetail order={data} />}</QueryState>
    </div>
  );
}

type OrderDialog =
  | { kind: "cancel" }
  | { kind: "review" }
  | { kind: "retry" }
  | { kind: "resend" }
  | { kind: "refund" }
  | { kind: "fulfill"; item: OrderItem }
  | { kind: "late"; payment: Payment }
  | null;

function OrderDetail({ order }: { order: AdminOrder }) {
  const isOwner = useIsOwner();
  const [dialog, setDialog] = useState<OrderDialog>(null);
  const close = () => setDialog(null);
  const path = { orderNo: order.orderNo };
  const items = order.items ?? [];
  const payments = order.payments ?? [];
  const refunds = order.refunds ?? [];
  const cases = order.cases ?? [];

  const cancel = useAct(() => unwrap(api.POST("/api/admin/orders/{orderNo}/cancel", { params: { path } })), { success: "已提交撤单，网关确认后订单关闭", onDone: close });
  const retry = useAct(() => unwrap(api.POST("/api/admin/orders/{orderNo}/retry-delivery", { params: { path } })), { success: "已重新尝试发货", onDone: close });
  const resend = useAct(() => unwrap(api.POST("/api/admin/orders/{orderNo}/resend-email", { params: { path } })), {
    success: (d) => (d.queued > 0 ? `已排队 ${d.queued} 封发货邮件` : "没有可重发的发货邮件"),
    onDone: close,
  });

  const paidLike = order.status === "paid" || order.status === "completed";
  const hasPendingAuto = order.status === "paid" && items.some((i) => i.fulfillment === "auto" && !i.delivered);
  const hasDelivered = items.some((i) => i.delivered);
  const hasLate = payments.some((p) => p.status === "late");
  const canRefund = isOwner && (paidLike || hasLate);
  const refundedCents = refunds.reduce((sum, r) => sum + r.amountCents, 0);

  return (
    <>
      <Card>
        <CardContent className="space-y-5 p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">订单号</p>
              <div className="mt-0.5 flex items-center gap-2">
                <h1 className="font-mono-num text-xl font-bold break-all text-foreground">{order.orderNo}</h1>
                <CopyButton value={order.orderNo} size="xs" variant="ghost" />
              </div>
            </div>
            <OrderStatusBadge status={order.status} />
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 md:grid-cols-4">
            <Info label="订单金额"><Money cents={order.totalCents} className="font-semibold" /></Info>
            <Info label="买家邮箱">{order.email}</Info>
            <Info label="买家类型">{order.claimed ? `会员 #${order.buyerId ?? "—"}` : "游客"}</Info>
            <Info label="下单时间"><OrderTime value={order.createdAt} withSeconds /></Info>
            {order.expiresAt && <Info label="支付截止"><OrderTime value={order.expiresAt} withSeconds /></Info>}
            {order.paidAt && <Info label="付款时间"><OrderTime value={order.paidAt} withSeconds /></Info>}
            {order.completedAt && <Info label="完成时间"><OrderTime value={order.completedAt} withSeconds /></Info>}
            {order.closedAt && <Info label="关闭时间"><OrderTime value={order.closedAt} withSeconds /></Info>}
            {order.closeReason && <Info label="关闭原因">{order.closeReason}</Info>}
          </dl>

          {order.status === "needs_review" && (
            <Notice action={<Button size="sm" onClick={() => setDialog({ kind: "review" })}>处理核实</Button>}>
              <strong>待人工核实：</strong>{order.reviewReason || "支付状态不明"}。请到收款网关后台确认这笔交易是否到账，再选择处理结果。
            </Notice>
          )}
          {hasPendingAuto && (
            <Notice tone="danger" action={<Button size="sm" variant="outline" loading={retry.isPending} onClick={() => setDialog({ kind: "retry" })}><RefreshCw className="h-3.5 w-3.5" />重试发货</Button>}>
              买家已付款，但部分自动发货商品卡密不足。请先补充卡密，再重试发货。
            </Notice>
          )}

          <div className="flex flex-wrap gap-2.5">
            {order.status === "awaiting_payment" && <Button variant="outline" onClick={() => setDialog({ kind: "cancel" })}>撤销订单</Button>}
            {hasDelivered && <Button variant="outline" onClick={() => setDialog({ kind: "resend" })}><Mail className="h-4 w-4" />重发发货邮件</Button>}
            {canRefund && <Button variant="outline" onClick={() => setDialog({ kind: "refund" })}>登记退款</Button>}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>商品与交付</CardTitle></CardHeader>
        <CardContent className="divide-y divide-border p-0">
          {items.map((item) => {
            const itemCases = cases.filter((c) => c.itemId === item.id);
            return (
              <div key={item.id} className="space-y-3 px-5 py-4 sm:px-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-foreground">{item.productName}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {item.skuName} · <span className="font-mono-num">{item.skuCode}</span> · <Money cents={item.unitPriceCents} /> × {item.quantity}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <Badge variant="secondary">{item.fulfillment === "auto" ? "自动发货" : "人工交付"}</Badge>
                    {item.delivered ? <Badge variant="success">已交付</Badge> : paidLike ? <Badge variant="warning">待交付</Badge> : null}
                    <Money cents={item.lineTotalCents} className="text-sm font-semibold" />
                  </div>
                </div>
                <InputValues values={item.inputValues} />
                {item.content && <SecretBlock label="交付内容" content={item.content} time={item.deliveredAt} />}
                {item.fulfillment === "manual" && !item.delivered && order.status === "paid" && (
                  <Button size="sm" onClick={() => setDialog({ kind: "fulfill", item })}>填写交付内容</Button>
                )}
                {itemCases.map((c) => (
                  <Link key={c.id} to="/workbench" search={{ tab: "cases", status: c.status }} className="flex items-center gap-2 text-xs text-primary no-underline hover:underline">
                    <Badge variant={c.status === "open" ? "warning" : "secondary"}>{c.status === "open" ? "售后处理中" : "售后已结案"}</Badge>
                    工单 #{c.id}：{c.reason.length > 40 ? `${c.reason.slice(0, 40)}…` : c.reason}
                  </Link>
                ))}
              </div>
            );
          })}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>支付记录</CardTitle></CardHeader>
        <CardContent className="p-0">
          {payments.length === 0 ? (
            <p className="px-6 pb-5 text-xs text-muted-foreground">还没有支付记录。</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>通道 / 交易号</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead className="text-right">金额</TableHead>
                    <TableHead>创建</TableHead>
                    <TableHead>确认</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {payments.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell>
                        <span className="text-xs font-medium">{p.channel === "mock" ? "模拟收款" : "LitePay"}</span>
                        {p.isCurrent && <Badge variant="secondary" className="ml-2">当前</Badge>}
                        <p className="font-mono-num mt-0.5 text-[11px] break-all text-muted-foreground">{p.providerRef || "尚未取得交易号"}</p>
                      </TableCell>
                      <TableCell>
                        <Badge variant={PAYMENT_STATUS[p.status].variant}>{PAYMENT_STATUS[p.status].label}</Badge>
                        {p.reviewedAt && <p className="mt-1 max-w-56 text-[11px] text-muted-foreground">已核销（{p.reviewedBy || "—"}）：{p.reviewNote}</p>}
                      </TableCell>
                      <TableCell className="text-right"><Money cents={p.amountCents} className="text-sm font-semibold" /></TableCell>
                      <TableCell className="text-xs whitespace-nowrap text-muted-foreground"><OrderTime value={p.createdAt} withSeconds /></TableCell>
                      <TableCell className="text-xs whitespace-nowrap text-muted-foreground"><OrderTime value={p.confirmedAt} withSeconds /></TableCell>
                      <TableCell className="text-right">
                        {p.status === "late" && !p.reviewedAt && <Button size="xs" onClick={() => setDialog({ kind: "late", payment: p })}>核销</Button>}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {refunds.length > 0 && (
        <Card>
          <CardHeader><CardTitle>退款记录</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {refunds.map((r) => (
              <div key={r.id} className="flex flex-wrap items-start justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="text-foreground">{r.reason}</p>
                  <p className="mt-0.5 text-muted-foreground">
                    凭证 <span className="font-mono-num break-all">{r.externalRef}</span> · {r.recordedBy || "—"} · <OrderTime value={r.createdAt} />
                    {r.itemId ? ` · 订单行 #${r.itemId}` : r.paymentId ? ` · 支付 #${r.paymentId}` : " · 整单"}
                  </p>
                </div>
                <Money cents={r.amountCents} className="text-sm font-semibold" />
              </div>
            ))}
            <p className="border-t border-border pt-3 text-right text-xs text-muted-foreground">
              累计退款 <Money cents={refundedCents} className="font-semibold text-foreground" />
            </p>
          </CardContent>
        </Card>
      )}

      <ConfirmDialog open={dialog?.kind === "cancel"} onOpenChange={close} title="撤销这笔订单？" danger loading={cancel.isPending} confirmLabel="撤销订单"
        description="会先请求收款网关撤销支付，网关确认后订单才关闭并释放库存。若买家此时恰好付款成功，订单会按已付款处理。" onConfirm={() => cancel.mutate()} />
      <ConfirmDialog open={dialog?.kind === "retry"} onOpenChange={close} title="重试发货？" loading={retry.isPending} confirmLabel="重试发货"
        description="会为尚未发货的自动发货商品重新分配卡密。请确认已经补充了足够的卡密。" onConfirm={() => retry.mutate()} />
      <ConfirmDialog open={dialog?.kind === "resend"} onOpenChange={close} title="重发发货邮件？" loading={resend.isPending} confirmLabel="重发邮件"
        description={`已交付的内容会再次发送到 ${order.email}。`} onConfirm={() => resend.mutate()} />
      {dialog?.kind === "review" && <ReviewDialog order={order} onClose={close} />}
      {dialog?.kind === "fulfill" && <FulfillDialog orderNo={order.orderNo} item={dialog.item} email={order.email} onClose={close} />}
      {dialog?.kind === "late" && <LatePaymentDialog payment={dialog.payment} onClose={close} />}
      {dialog?.kind === "refund" && <RefundDialog order={order} onClose={close} />}
    </>
  );
}

function ReviewDialog({ order, onClose }: { order: AdminOrder; onClose: () => void }) {
  const [decision, setDecision] = useState<"paid" | "close">("paid");
  const [note, setNote] = useState("");
  const act = useAct(
    () => unwrap(api.POST("/api/admin/orders/{orderNo}/review", { params: { path: { orderNo: order.orderNo } }, body: { decision, note: note.trim(), version: order.version } })),
    { success: "核实结果已保存", onDone: onClose, silentError: true },
  );
  return (
    <FormDialog open onClose={onClose} title="处理待核实订单" description={order.reviewReason} pending={act.isPending} error={act.error} danger={decision === "close"}
      submitLabel={decision === "paid" ? "确认已收款并发货" : "确认未收款并关单"} onSubmit={() => act.mutate()}>
      <Field label="核实结果" required>
        <Select value={decision} onChange={(e) => setDecision(e.target.value as "paid" | "close")}>
          <option value="paid">网关已到账：按已付款处理并发货</option>
          <option value="close">网关未到账：关闭订单并释放库存</option>
        </Select>
      </Field>
      <Field label="核实说明" required hint="写明依据，例如网关后台的交易号与状态。会记入审计日志。">
        <Textarea required rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {decision === "close" && <Notice tone="danger">关单后若这笔钱实际到账，只能通过退款处理。请确认网关侧确实没有收款。</Notice>}
    </FormDialog>
  );
}

/** 人工交付：订单详情与待办工作台共用。 */
export function FulfillDialog({ orderNo, item, email, onClose }: { orderNo: string; item: { id: number; productName: string; skuName: string; quantity: number }; email: string; onClose: () => void }) {
  const [content, setContent] = useState("");
  const act = useAct(
    () => unwrap(api.POST("/api/admin/orders/{orderNo}/items/{itemId}/fulfill", { params: { path: { orderNo, itemId: item.id } }, body: { content: content.trim() } })),
    { success: "已交付，内容会发送到买家邮箱", onDone: onClose, silentError: true },
  );
  return (
    <FormDialog open onClose={onClose} title="人工交付" description={`${item.productName} · ${item.skuName} × ${item.quantity}`} pending={act.isPending} error={act.error}
      submitLabel="确认交付" onSubmit={() => act.mutate()}>
      <Field label="交付内容" required hint={`买家可在订单页看到，并会发送到 ${email}。提交后不可修改。`}>
        <Textarea required rows={6} maxLength={20000} value={content} onChange={(e) => setContent(e.target.value)} className="font-mono-num" />
      </Field>
    </FormDialog>
  );
}

function LatePaymentDialog({ payment, onClose }: { payment: Payment; onClose: () => void }) {
  const [note, setNote] = useState("");
  const act = useAct(
    () => unwrap(api.POST("/api/admin/payments/{id}/review", { params: { path: { id: payment.id } }, body: { note: note.trim() } })),
    { success: "迟到款已核销", onDone: onClose, silentError: true },
  );
  return (
    <FormDialog open onClose={onClose} title="核销迟到款" pending={act.isPending} error={act.error} submitLabel="确认核销" onSubmit={() => act.mutate()}
      description={<>订单关闭后才到账的 <Money cents={payment.amountCents} />。核销只是记录你的处理结果，不会自动退款或发货。</>}>
      <Field label="处理说明" required hint="例如「已原路退回，凭证见退款记录」。">
        <Textarea required rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

function RefundDialog({ order, onClose }: { order: AdminOrder; onClose: () => void }) {
  const latePayments = (order.payments ?? []).filter((p) => p.status === "late");
  const paidLike = order.status === "paid" || order.status === "completed";
  // 退款对象：order（整单）/ item:<id> / payment:<id>
  const [target, setTarget] = useState(paidLike ? "order" : `payment:${latePayments[0]?.id ?? ""}`);
  const [amount, setAmount] = useState("");
  const [externalRef, setExternalRef] = useState("");
  const [reason, setReason] = useState("");
  const [amountError, setAmountError] = useState("");
  const act = useAct(
    (amountCents: number) => {
      const [kind, id] = target.split(":");
      return unwrap(api.POST("/api/admin/orders/{orderNo}/refunds", {
        params: { path: { orderNo: order.orderNo } },
        body: {
          amountCents, externalRef: externalRef.trim(), reason: reason.trim(),
          ...(kind === "item" ? { itemId: Number(id) } : {}),
          ...(kind === "payment" ? { paymentId: Number(id) } : {}),
        },
      }));
    },
    { success: "退款已登记", onDone: onClose, silentError: true },
  );
  const submit = () => {
    const cents = parseCents(amount);
    if (cents === null || cents <= 0) {
      setAmountError("请输入正确的金额，例如 12.50");
      return;
    }
    setAmountError("");
    act.mutate(cents);
  };
  return (
    <FormDialog open onClose={onClose} title="登记退款" pending={act.isPending} error={act.error} submitLabel="登记退款" onSubmit={submit}
      description="LiteShop 不会自动打款：请先在站外完成退款，再在这里登记凭证。">
      <Field label="退款对象" required>
        <Select value={target} onChange={(e) => setTarget(e.target.value)}>
          {paidLike && <option value="order">整单</option>}
          {paidLike && (order.items ?? []).map((i) => <option key={i.id} value={`item:${i.id}`}>{i.productName} · {i.skuName}</option>)}
          {latePayments.map((p) => <option key={p.id} value={`payment:${p.id}`}>迟到款 #{p.id}</option>)}
        </Select>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="退款金额（USD）" required error={amountError || undefined}>
          <Input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className="font-mono-num" />
        </Field>
        <Field label="退款凭证号" required hint="链上哈希或转账流水，不能重复。">
          <Input required maxLength={200} value={externalRef} onChange={(e) => setExternalRef(e.target.value)} className="font-mono-num" />
        </Field>
      </div>
      <Field label="退款原因" required hint="买家可以在订单页看到。">
        <Textarea required rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </FormDialog>
  );
}
