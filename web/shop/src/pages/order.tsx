import {
  Badge, Button, Card, CardContent, CardHeader, CardTitle, ConfirmDialog, CopyButton, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, Field, Input, Money, Notice, OrderStatusBadge, OrderTime, Skeleton, Textarea, isApiError, errorMessage, toast, unwrap,
} from "@liteshop/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { LifeBuoy, PackageCheck, Hourglass } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, ensureSession, isPendingStatus, useSession, type Order, type OrderItem, type SupportCase } from "../lib/api";
import { loadCredentials, saveCredentials, type OrderCredentials } from "../lib/storage";

const orderKey = (orderNo: string) => ["order", orderNo] as const;

async function fetchOrder(orderNo: string, creds: OrderCredentials | null): Promise<Order> {
  await ensureSession();
  return unwrap(api.POST("/api/shop/orders/{orderNo}/view", { params: { path: { orderNo } }, body: creds ?? {} }));
}

/** 游客查单表单。验证通过后把凭据留在本次会话里，并把订单放进缓存。 */
export function OrderAccessForm({ orderNo: fixedOrderNo, onSuccess }: { orderNo?: string; onSuccess: (orderNo: string) => void }) {
  const queryClient = useQueryClient();
  const [orderNo, setOrderNo] = useState(fixedOrderNo ?? "");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const lookup = useMutation({
    mutationFn: async () => {
      const no = orderNo.trim().toUpperCase();
      const creds = { email: email.trim(), password: password.trim() };
      const order = await fetchOrder(no, creds);
      return { no, creds, order };
    },
    onSuccess: ({ no, creds, order }) => {
      saveCredentials(no, creds);
      queryClient.setQueryData(orderKey(no), order);
      onSuccess(no);
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!lookup.isPending) lookup.mutate();
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      {!fixedOrderNo && (
        <Field label="订单号" required>
          <Input required value={orderNo} onChange={(e) => setOrderNo(e.target.value)} placeholder="LS…" autoCapitalize="characters" autoComplete="off" maxLength={40} className="font-mono-num" />
        </Field>
      )}
      <Field label="下单邮箱" required>
        <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" maxLength={254} />
      </Field>
      <Field label="查单密码" required hint="下单成功后页面上显示的密码。">
        <Input required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" maxLength={64} className="font-mono-num" />
      </Field>
      {lookup.isError && (
        <Notice tone="danger">
          {isApiError(lookup.error, "NOT_FOUND") ? "订单号、邮箱或查单密码不正确" : errorMessage(lookup.error, "查询失败，请稍后再试")}
        </Notice>
      )}
      <Button type="submit" size="lg" className="w-full" loading={lookup.isPending}>查询订单</Button>
    </form>
  );
}

export function OrderQueryPage() {
  const navigate = useNavigate();
  return (
    <Card className="animate-fade-up mx-auto max-w-md">
      <CardHeader><CardTitle>查询订单</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <OrderAccessForm onSuccess={(orderNo) => void navigate({ to: "/orders/$orderNo", params: { orderNo } })} />
        <p className="text-center text-xs text-muted-foreground">
          已注册会员？<Link to="/account" className="text-primary">登录后查看全部订单</Link>
        </p>
      </CardContent>
    </Card>
  );
}

export function OrderPage({ orderNo }: { orderNo: string }) {
  const queryClient = useQueryClient();
  const { data: session, isPending: sessionPending } = useSession();
  const [creds, setCreds] = useState(() => loadCredentials(orderNo));
  const canTry = creds !== null || session?.authenticated === true;

  const order = useQuery({
    queryKey: orderKey(orderNo),
    queryFn: () => fetchOrder(orderNo, loadCredentials(orderNo)),
    enabled: canTry,
    staleTime: 0,
    retry: (count, error) => !isApiError(error) && count < 1,
    refetchInterval: (query) => (!query.state.error && isPendingStatus(query.state.data?.status) ? 5000 : false),
  });

  if (sessionPending && !creds) return <Skeleton className="mx-auto h-80 max-w-3xl rounded-xl" />;

  // 没有凭据，或凭据不被接受：让访客输入邮箱与查单密码。
  if (!canTry || (!order.data && isApiError(order.error, "NOT_FOUND"))) {
    return (
      <Card className="animate-fade-up mx-auto max-w-md">
        <CardHeader>
          <CardTitle>查看订单</CardTitle>
          <p className="font-mono-num text-xs text-muted-foreground">{orderNo}</p>
        </CardHeader>
        <CardContent>
          <OrderAccessForm orderNo={orderNo} onSuccess={() => setCreds(loadCredentials(orderNo))} />
        </CardContent>
      </Card>
    );
  }
  if (!order.data) {
    if (order.isError) {
      return (
        <Notice tone="danger" className="mx-auto max-w-3xl" action={<Button size="sm" variant="outline" onClick={() => order.refetch()}>重试</Button>}>
          {errorMessage(order.error, "订单加载失败，请稍后再试")}
        </Notice>
      );
    }
    return <Skeleton className="mx-auto h-80 max-w-3xl rounded-xl" />;
  }

  return (
    <OrderDetail
      order={order.data}
      creds={creds}
      loggedIn={session?.authenticated === true}
      onChanged={() => queryClient.invalidateQueries({ queryKey: orderKey(orderNo) })}
    />
  );
}

function OrderDetail({ order, creds, loggedIn, onChanged }: { order: Order; creds: OrderCredentials | null; loggedIn: boolean; onChanged: () => Promise<void> }) {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [caseItem, setCaseItem] = useState<OrderItem | null>(null);
  const path = { orderNo: order.orderNo };
  const body = creds ?? {};
  const items = order.items ?? [];
  const cases = order.cases ?? [];
  const refunds = order.refunds ?? [];

  const cancel = useMutation({
    mutationFn: async () => {
      await ensureSession();
      return unwrap(api.POST("/api/shop/orders/{orderNo}/cancel", { params: { path }, body }));
    },
    onSuccess: async () => {
      setConfirmCancel(false);
      toast.success("已提交取消，订单确认撤销后关闭");
      await onChanged();
    },
    onError: async (error) => {
      setConfirmCancel(false);
      toast.error(errorMessage(error, "取消失败，请稍后再试"));
      await onChanged();
    },
  });

  const claim = useMutation({
    mutationFn: async () => {
      await ensureSession();
      return unwrap(api.POST("/api/shop/orders/{orderNo}/claim", { params: { path }, body }));
    },
    onSuccess: async () => {
      toast.success("订单已归入你的账号");
      await onChanged();
    },
    onError: (error) => toast.error(errorMessage(error, "认领失败，请稍后再试")),
  });

  const canOpenCase = order.status === "paid" || order.status === "completed";
  const refundedCents = refunds.reduce((sum, r) => sum + r.amountCents, 0);

  return (
    <div className="animate-fade-up mx-auto max-w-3xl space-y-5">
      <Card>
        <CardContent className="space-y-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">订单号</p>
              <div className="mt-0.5 flex items-center gap-2">
                <h1 className="font-mono-num text-lg font-bold break-all text-foreground">{order.orderNo}</h1>
                <CopyButton value={order.orderNo} size="xs" variant="ghost" />
              </div>
            </div>
            <OrderStatusBadge status={order.status} />
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-4">
            <Info label="订单金额"><Money cents={order.totalCents} className="text-sm font-semibold" /></Info>
            <Info label="下单邮箱"><span className="break-all">{order.email}</span></Info>
            <Info label="下单时间"><OrderTime value={order.createdAt} /></Info>
            {order.paidAt && <Info label="付款时间"><OrderTime value={order.paidAt} /></Info>}
            {order.status === "awaiting_payment" && order.expiresAt && <Info label="支付截止"><OrderTime value={order.expiresAt} /></Info>}
            {order.closedAt && <Info label="关闭时间"><OrderTime value={order.closedAt} /></Info>}
          </dl>
          {order.status === "closed" && order.closeReason && <Notice tone="info">关闭原因：{order.closeReason}</Notice>}
          {order.status === "needs_review" && <Notice>订单的支付状态需要店主人工核实，请保留订单号并耐心等待，无需重复付款。</Notice>}
          {order.status === "cancelling" && <Notice tone="info">正在向收款通道确认撤销，请不要再付款。</Notice>}

          {(order.status === "awaiting_payment" || (loggedIn && !order.claimed)) && (
            <div className="flex flex-wrap gap-2.5">
              {order.status === "awaiting_payment" && (
                <>
                  <Button asChild>
                    <Link to="/pay/$orderNo" params={{ orderNo: order.orderNo }}>去付款</Link>
                  </Button>
                  <Button variant="outline" onClick={() => setConfirmCancel(true)}>取消订单</Button>
                </>
              )}
              {loggedIn && !order.claimed && (
                <Button variant="outline" loading={claim.isPending} onClick={() => claim.mutate()}>归入我的账号</Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>商品与交付</CardTitle></CardHeader>
        <CardContent className="divide-y divide-border p-0">
          {items.map((item) => {
            const itemCases = cases.filter((c) => c.itemId === item.id);
            const hasOpenCase = itemCases.some((c) => c.status === "open");
            return (
              <div key={item.id} className="space-y-3 px-5 py-4 sm:px-6">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-foreground">{item.productName}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {item.skuName} · <Money cents={item.unitPriceCents} /> × {item.quantity}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    <Money cents={item.lineTotalCents} className="text-sm font-semibold" />
                    {item.delivered ? (
                      <Badge variant="success"><PackageCheck className="h-3 w-3" />已交付</Badge>
                    ) : canOpenCase ? (
                      <Badge variant="warning"><Hourglass className="h-3 w-3" />{item.fulfillment === "manual" ? "等待人工处理" : "等待补货发货"}</Badge>
                    ) : null}
                  </div>
                </div>

                {Object.keys(item.inputValues ?? {}).length > 0 && (
                  <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
                    {Object.entries(item.inputValues ?? {}).map(([k, v]) => (
                      <div key={k} className="flex gap-2">
                        <dt className="shrink-0 text-muted-foreground">{k}</dt>
                        <dd className="min-w-0 break-all text-foreground">{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}

                {item.content && <SecretBlock label="交付内容" content={item.content} time={item.deliveredAt} />}

                {itemCases.map((c) => <CaseBlock key={c.id} supportCase={c} />)}

                {canOpenCase && !hasOpenCase && (
                  <Button variant="ghost" size="xs" onClick={() => setCaseItem(item)}>
                    <LifeBuoy className="h-3.5 w-3.5" />
                    申请售后
                  </Button>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>

      {refunds.length > 0 && (
        <Card>
          <CardHeader><CardTitle>退款记录</CardTitle></CardHeader>
          <CardContent className="space-y-2.5">
            {refunds.map((r) => (
              <div key={r.id} className="flex flex-wrap items-start justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="text-foreground">{r.reason}</p>
                  <OrderTime value={r.createdAt} className="text-muted-foreground" />
                </div>
                <Money cents={r.amountCents} className="text-sm font-semibold" />
              </div>
            ))}
            <p className="border-t border-border pt-2.5 text-right text-xs text-muted-foreground">
              累计退款 <Money cents={refundedCents} className="font-semibold text-foreground" />
            </p>
          </CardContent>
        </Card>
      )}

      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="取消这笔订单？"
        description="取消后为你保留的库存会被释放。如果你已经付款，请不要取消，等待到账即可。"
        confirmLabel="取消订单"
        cancelLabel="再想想"
        danger
        loading={cancel.isPending}
        onConfirm={() => cancel.mutate()}
      />
      <OpenCaseDialog orderNo={order.orderNo} item={caseItem} creds={creds} onClose={() => setCaseItem(null)} onOpened={onChanged} />
    </div>
  );
}

function Info({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-foreground">{children}</dd>
    </div>
  );
}

/** 卡密等敏感内容：保留原始换行，便于整段复制。 */
function SecretBlock({ label, content, time }: { label: string; content: string; time?: string }) {
  return (
    <div className="rounded-lg border border-border bg-muted/40">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {label}
          {time && <> · <OrderTime value={time} /></>}
        </span>
        <CopyButton value={content} size="xs" variant="ghost" />
      </div>
      <pre className="font-mono-num max-h-72 overflow-auto px-3.5 py-2.5 text-xs leading-relaxed break-all whitespace-pre-wrap text-foreground select-all">{content}</pre>
    </div>
  );
}

const CASE_ACTION_LABEL: Record<string, string> = { reply: "客服回复", supplement: "补发", close: "结案" };

function CaseBlock({ supportCase: c }: { supportCase: SupportCase }) {
  return (
    <div className="space-y-2.5 rounded-lg border border-border px-3.5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">售后工单 #{c.id}</span>
        <Badge variant={c.status === "open" ? "warning" : "secondary"}>{c.status === "open" ? "处理中" : "已结案"}</Badge>
      </div>
      <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
        <OrderTime value={c.createdAt} /> 你提交：{c.reason}
      </p>
      {(c.events ?? []).map((e, i) => (
        <div key={i} className="space-y-1.5 border-t border-border pt-2.5 text-xs">
          <p className="leading-relaxed break-words whitespace-pre-wrap text-foreground">
            <span className="text-muted-foreground"><OrderTime value={e.createdAt} /> {CASE_ACTION_LABEL[e.action] ?? e.action}：</span>
            {e.message}
          </p>
          {e.content && <SecretBlock label="补发内容" content={e.content} />}
        </div>
      ))}
    </div>
  );
}

function OpenCaseDialog({ orderNo, item, creds, onClose, onOpened }: { orderNo: string; item: OrderItem | null; creds: OrderCredentials | null; onClose: () => void; onOpened: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const open = useMutation({
    mutationFn: async (itemId: number) => {
      await ensureSession();
      return unwrap(api.POST("/api/shop/orders/{orderNo}/items/{itemId}/cases", {
        params: { path: { orderNo, itemId } },
        body: { ...(creds ?? {}), reason: reason.trim() },
      }));
    },
    onSuccess: async () => {
      setReason("");
      onClose();
      toast.success("售后申请已提交，处理结果会显示在本页");
      await onOpened();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (item && !open.isPending) open.mutate(item.id);
  };

  return (
    <Dialog open={item !== null} onOpenChange={(next) => { if (!next && !open.isPending) { open.reset(); onClose(); } }}>
      <DialogContent>
        <form onSubmit={onSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>申请售后</DialogTitle>
            <DialogDescription>{item ? `${item.productName} · ${item.skuName}` : ""}</DialogDescription>
          </DialogHeader>
          <Field label="问题描述" required hint="请说明遇到的问题，例如卡密无效、未收到商品等。">
            <Textarea required rows={4} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {open.isError && <Notice tone="danger">{errorMessage(open.error, "提交失败，请稍后再试")}</Notice>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={open.isPending} onClick={() => { open.reset(); onClose(); }}>取消</Button>
            <Button type="submit" loading={open.isPending}>提交申请</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
