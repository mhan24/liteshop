import { Badge, Card, CardContent, CardHeader, CardTitle, cn, EmptyState, Money, OrderStatusBadge, OrderTime, PageHeader, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, unwrap } from "@liteshop/shared";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, Banknote, ClipboardList, LifeBuoy, PackageX, ReceiptText, ShieldQuestion, TimerOff, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { QueryState } from "../components/common";
import { api, type OrderSummary } from "../lib/api";

export const dashboardQuery = queryOptions({
  queryKey: ["dashboard"] as const,
  queryFn: () => unwrap(api.GET("/api/admin/dashboard")),
});

function Tile({ icon: Icon, label, value, hint, attention, children }: { icon: LucideIcon; label: string; value: ReactNode; hint: string; attention?: boolean; children?: ReactNode }) {
  return (
    <Card className={cn("relative transition-colors", children && "hover:border-primary/40", attention && "border-[#f5a623]/50")}>
      <CardContent className="p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">{label}</span>
          <Icon className={cn("h-4 w-4", attention ? "text-[#d97706] dark:text-amber-400" : "text-muted-foreground")} />
        </div>
        <div className="font-mono-num mt-2 text-2xl font-bold text-foreground">{value}</div>
        <p className="mt-1 text-[11px] text-muted-foreground">{hint}</p>
        {children}
      </CardContent>
    </Card>
  );
}

// 整块可点：链接铺满卡片。
const cover = "absolute inset-0 rounded-xl focus-visible:ring-3 focus-visible:ring-primary/25 focus-visible:outline-none";

export function DashboardPage() {
  const dashboard = useQuery(dashboardQuery);
  return (
    <div className="space-y-6">
      <PageHeader title="经营概览" desc="最近 24 小时的成交，以及需要你处理的事项。" />
      <QueryState query={dashboard}>
        {(d) => (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Tile icon={Banknote} label="24 小时成交额" value={<Money cents={d.paidAmountCents} />} hint="已确认收款的订单金额" />
              <Tile icon={ReceiptText} label="24 小时成交单数" value={d.paidOrders} hint="已付款与已完成的订单" />
              <Tile icon={ShieldQuestion} label="待核实订单" value={d.needsReview} hint="支付状态不明，需人工确认" attention={d.needsReview > 0}>
                <Link to="/orders" search={{ review: true }} className={cover} aria-label="查看待核实订单" />
              </Tile>
              <Tile icon={TimerOff} label="迟到款" value={d.latePayments} hint="订单关闭后才到账，待核销" attention={d.latePayments > 0}>
                <Link to="/orders" search={{ review: true }} className={cover} aria-label="查看迟到款订单" />
              </Tile>
              <Tile icon={ClipboardList} label="待人工交付" value={d.manualPending} hint="已付款、等待处理的订单行" attention={d.manualPending > 0}>
                <Link to="/workbench" search={{ tab: "manual" }} className={cover} aria-label="前往人工交付队列" />
              </Tile>
              <Tile icon={LifeBuoy} label="未结售后" value={d.openCases} hint="买家提交、尚未结案的工单" attention={d.openCases > 0}>
                <Link to="/workbench" search={{ tab: "cases" }} className={cover} aria-label="前往售后工单" />
              </Tile>
              <Tile icon={PackageX} label="付款后缺货" value={d.shortStock} hint="卡密不足，补货后重试发货" attention={d.shortStock > 0}>
                <Link to="/orders" search={{ shortStock: true }} className={cover} aria-label="查看缺货订单" />
              </Tile>
              <Tile icon={AlertTriangle} label="低库存规格" value={(d.lowStock ?? []).length} hint="库存低于告警阈值" attention={(d.lowStock ?? []).length > 0}>
                <Link to="/inventory" className={cover} aria-label="前往卡密库存" />
              </Tile>
            </div>

            <div className="grid items-start gap-6 xl:grid-cols-[1fr_22rem]">
              <Card>
                <CardHeader className="flex-row items-center justify-between">
                  <CardTitle>最近订单</CardTitle>
                  <Link to="/orders" className="text-xs text-primary">全部订单</Link>
                </CardHeader>
                <CardContent className="p-0">
                  <OrderTable orders={d.recentOrders ?? []} />
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle>低库存</CardTitle></CardHeader>
                <CardContent className="space-y-3">
                  {(d.lowStock ?? []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">没有低于告警阈值的规格。</p>
                  ) : (
                    (d.lowStock ?? []).map((s) => (
                      <div key={s.skuId} className="flex items-center justify-between gap-3 text-xs">
                        <div className="min-w-0">
                          <p className="truncate font-medium text-foreground">{s.productName}</p>
                          <p className="truncate text-muted-foreground">{s.skuName} · {s.fulfillment === "auto" ? "卡密" : "人工"}</p>
                        </div>
                        <Badge variant={s.stock === 0 ? "destructive" : "warning"}>剩 {s.stock}</Badge>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>
            </div>
          </>
        )}
      </QueryState>
    </div>
  );
}

/** 订单摘要表格，概览页与订单列表共用。 */
export function OrderTable({ orders }: { orders: OrderSummary[] }) {
  if (orders.length === 0) return <EmptyState icon={<ReceiptText />} title="没有订单" description="符合条件的订单会显示在这里。" />;
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>订单</TableHead>
            <TableHead>买家</TableHead>
            <TableHead>状态</TableHead>
            <TableHead className="text-right">金额</TableHead>
            <TableHead>下单时间</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orders.map((o) => (
            <TableRow key={o.orderNo}>
              <TableCell>
                <Link to="/orders/$orderNo" params={{ orderNo: o.orderNo }} className="font-mono-num text-xs font-semibold text-primary no-underline hover:underline">{o.orderNo}</Link>
                <p className="mt-0.5 max-w-64 truncate text-xs text-muted-foreground">{o.summary}</p>
              </TableCell>
              <TableCell className="max-w-48 truncate text-xs">{o.email}</TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <OrderStatusBadge status={o.status} />
                  {o.shortStock && <Badge variant="destructive">缺货</Badge>}
                  {o.hasLatePayment && <Badge variant="warning">迟到款</Badge>}
                </div>
                {o.reviewReason && <p className="mt-1 max-w-64 truncate text-[11px] text-muted-foreground" title={o.reviewReason}>{o.reviewReason}</p>}
              </TableCell>
              <TableCell className="text-right"><Money cents={o.totalCents} className="text-sm font-semibold" /></TableCell>
              <TableCell className="text-xs whitespace-nowrap text-muted-foreground"><OrderTime value={o.createdAt} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
