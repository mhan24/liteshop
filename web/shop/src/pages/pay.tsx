import { Button, Card, CardContent, CopyBox, formatCountdown, Money, Notice, OrderStatusBadge, Skeleton, isApiError, errorMessage, toast, unwrap } from "@liteshop/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CheckCircle2, Clock, ExternalLink, FlaskConical, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { NotFoundPage } from "../components/layout";
import { api, isPendingStatus, orderStatusQuery, useSite } from "../lib/api";
import { loadCredentials } from "../lib/storage";

/** 距离截止时间的剩余秒数，每秒更新。 */
function useSecondsLeft(deadline: string | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  if (!deadline) return null;
  return Math.max(0, Math.floor((new Date(deadline).getTime() - now) / 1000));
}

const STATUS_COPY: Record<string, { title: string; desc: string }> = {
  awaiting_payment_init: { title: "正在创建支付", desc: "正在向收款通道申请支付链接，通常几秒内完成。" },
  awaiting_payment: { title: "等待付款", desc: "请在截止时间前完成付款，到账后本页会自动更新。" },
  cancelling: { title: "订单关闭中", desc: "正在向收款通道确认撤销，请不要再付款。" },
  needs_review: { title: "订单待人工核实", desc: "支付状态需要店主确认，请保留订单号并联系客服，无需重复付款。" },
  paid: { title: "付款成功，正在交付", desc: "已收到付款，自动发货的商品马上送达；人工处理的商品请稍候。" },
  completed: { title: "订单已完成", desc: "商品已全部交付，内容也已发送到下单邮箱。" },
  closed: { title: "订单已关闭", desc: "订单未付款或已取消。如已付款，请联系客服处理。" },
};

export function PayPage({ orderNo }: { orderNo: string }) {
  const status = useQuery({
    ...orderStatusQuery(orderNo),
    retry: (count, error) => !isApiError(error, "NOT_FOUND") && count < 2,
    // 状态还会变化时每 3 秒轮询一次；到达终态后停止。
    refetchInterval: (query) => (query.state.error ? false : isPendingStatus(query.state.data?.status) || !query.state.data ? 3000 : false),
  });
  const creds = loadCredentials(orderNo);
  const order = status.data;
  const secondsLeft = useSecondsLeft(order?.status === "awaiting_payment" ? order.expiresAt : undefined);

  if (status.isPending) return <Skeleton className="mx-auto h-80 max-w-xl rounded-xl" />;
  if (!order) {
    if (isApiError(status.error, "NOT_FOUND")) return <NotFoundPage />;
    return (
      <Notice tone="danger" className="mx-auto max-w-xl" action={<Button size="sm" variant="outline" onClick={() => status.refetch()}>重试</Button>}>
        {errorMessage(status.error, "订单状态加载失败，请稍后再试")}
      </Notice>
    );
  }

  const copy = STATUS_COPY[order.status] ?? { title: "订单状态", desc: "" };
  const delivered = order.status === "paid" || order.status === "completed";
  const expired = order.status === "awaiting_payment" && secondsLeft === 0;

  return (
    <div className="animate-fade-up mx-auto max-w-xl space-y-5">
      <Card>
        <CardContent className="space-y-5 p-6 text-center">
          <div className="flex justify-center">
            {delivered ? (
              <CheckCircle2 className="h-12 w-12 text-[#00b894] dark:text-[#00d4b6]" />
            ) : order.status === "closed" ? (
              <XCircle className="h-12 w-12 text-muted-foreground" />
            ) : (
              <Clock className="h-12 w-12 text-primary" />
            )}
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-foreground">{copy.title}</h1>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{copy.desc}</p>
          </div>
          <div className="flex items-center justify-center gap-3">
            <Money cents={order.totalCents} className="text-3xl font-bold" />
            <OrderStatusBadge status={order.status} />
          </div>

          {order.status === "awaiting_payment" && (
            <div className="space-y-3">
              {secondsLeft !== null && (
                <p className="text-sm text-muted-foreground" aria-live="off">
                  {expired ? "支付已超时，订单即将关闭" : <>剩余支付时间 <span className="font-mono-num font-semibold text-foreground">{formatCountdown(secondsLeft)}</span></>}
                </p>
              )}
              {order.paymentUrl && !expired && (
                <Button asChild size="lg" className="w-full">
                  <a href={order.paymentUrl} rel="noopener noreferrer">
                    前往收银台付款
                    <ExternalLink className="h-4 w-4" />
                  </a>
                </Button>
              )}
            </div>
          )}

          {(delivered || order.status === "needs_review" || order.status === "closed") && (
            <Button asChild size="lg" variant={delivered ? "default" : "outline"} className="w-full">
              <Link to="/orders/$orderNo" params={{ orderNo }}>{delivered ? "查看订单与卡密" : "查看订单详情"}</Link>
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3 p-5">
          <CopyBox label="订单号" value={order.orderNo} />
          {creds && (
            <>
              <CopyBox label="查单密码" value={creds.password} desc={`下单邮箱：${creds.email}`} />
              <Notice>请立即保存订单号与查单密码：关闭页面后密码不再显示，游客查单必须同时提供订单号、邮箱和查单密码。</Notice>
            </>
          )}
          {!delivered && (
            <Button asChild variant="ghost" size="sm" className="w-full">
              <Link to="/orders/$orderNo" params={{ orderNo }}>查看订单详情</Link>
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** 模拟收银台：仅在 PAYMENT_DRIVER=mock 的开发环境可用。 */
export function MockPayPage({ orderNo }: { orderNo: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: site } = useSite();
  const status = useQuery({ ...orderStatusQuery(orderNo), enabled: orderNo !== "" });
  const pay = useMutation({
    mutationFn: () => unwrap(api.POST("/api/shop/mock-pay/{orderNo}", { params: { path: { orderNo } } })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["order-status", orderNo] });
      void navigate({ to: "/pay/$orderNo", params: { orderNo }, replace: true });
    },
    onError: (error) => toast.error(errorMessage(error, "模拟支付失败")),
  });

  if (!orderNo || (site && !site.mockPayment)) return <NotFoundPage />;

  return (
    <Card className="animate-fade-up mx-auto max-w-md">
      <CardContent className="space-y-5 p-6 text-center">
        <FlaskConical className="mx-auto h-10 w-10 text-primary" />
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground">模拟收银台</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">当前是模拟收款模式，不会产生真实扣款。</p>
        </div>
        <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-left text-xs">
          <div className="flex justify-between gap-3"><span className="text-muted-foreground">订单号</span><span className="font-mono-num font-semibold">{orderNo}</span></div>
          <div className="mt-2 flex justify-between gap-3">
            <span className="text-muted-foreground">金额</span>
            {status.data ? <Money cents={status.data.totalCents} className="font-semibold" /> : <span>—</span>}
          </div>
        </div>
        <Button size="lg" className="w-full" loading={pay.isPending} disabled={status.data ? status.data.status !== "awaiting_payment" : false} onClick={() => pay.mutate()}>
          模拟支付成功
        </Button>
        <Button asChild variant="ghost" size="sm" className="w-full">
          <Link to="/pay/$orderNo" params={{ orderNo }}>返回订单</Link>
        </Button>
      </CardContent>
    </Card>
  );
}
