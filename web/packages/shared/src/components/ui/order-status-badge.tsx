import { Badge, type BadgeVariant } from "./badge";

/** 与后端 order_status 枚举一一对应。 */
export type OrderStatus = "awaiting_payment_init" | "awaiting_payment" | "cancelling" | "needs_review" | "paid" | "completed" | "closed";

export const ORDER_STATUS_META: Record<OrderStatus, { variant: BadgeVariant; label: string; dot?: boolean; pulse?: boolean }> = {
  awaiting_payment_init: { variant: "warning", label: "创建支付中", dot: true, pulse: true },
  awaiting_payment: { variant: "info", label: "待付款", dot: true, pulse: true },
  cancelling: { variant: "secondary", label: "关闭中", dot: true, pulse: true },
  needs_review: { variant: "warning", label: "待人工核实", dot: true },
  paid: { variant: "default", label: "已付款，交付中", dot: true, pulse: true },
  completed: { variant: "success", label: "已完成", dot: true },
  closed: { variant: "secondary", label: "已关闭" },
};

export function OrderStatusBadge({ status, className }: { status: string; className?: string }) {
  const meta = ORDER_STATUS_META[status as OrderStatus];
  return (
    <Badge variant={meta?.variant ?? "secondary"} dot={meta?.dot} pulse={meta?.pulse} className={className}>
      {meta?.label ?? status}
    </Badge>
  );
}
