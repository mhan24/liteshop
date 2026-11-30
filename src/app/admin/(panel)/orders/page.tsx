import { OrderTime } from "@/components/ui/order-time";
import { DeskHeading } from "@/components/admin/desk-heading";
import Link from "next/link";
import { env } from "@/lib/env";
import { listOperations } from "@/server/operations";
import { reviewLatePayment } from "@/actions/review-payment";
import { formatMoney } from "@/lib/money";
import { requireAdminPageSession } from "@/server/admin-auth";
import { Badge } from "@/components/ui/input";
import { AdminForm } from "@/components/admin/admin-form";
import { closeOrderAction, resolveReconcilingAction, retryDeliveryAction } from "@/actions/admin";

export const dynamic = "force-dynamic";

const STATUS_LABEL: Record<string, { label: string; tone: "neutral" | "green" | "yellow" | "blue" | "red" }> =
  {
    pending: { label: "待支付", tone: "neutral" },
    paid: { label: "已付款 · 交付中", tone: "blue" },
    completed: { label: "已完成", tone: "green" },
    closed: { label: "已关闭", tone: "neutral" },
    reconciling: { label: "待核实", tone: "yellow" },
  };

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ queue?: string; page?: string }>;
}) {
  const { csrf } = await requireAdminPageSession();
  const params = await searchParams;
  const queue = params.queue === "review" || params.queue === "stock" ? params.queue : "";
  const page = Math.max(1, Math.min(100000, Number.parseInt(params.page ?? "1", 10) || 1));
  const { rows, more } = await listOperations(queue, page);
  const url = (q: string, p = 1) => `${env.ADMIN_PATH}/orders?queue=${q}&page=${p}`;

  return (
    <div className="desk-page">
      <DeskHeading title="订单管理" />
      <nav aria-label="订单筛选" className="desk-tabs">
        {(
          [
            ["", "全部订单"],
            ["review", "待核款"],
            ["stock", "付款后缺货"],
          ] as const
        ).map(([q, label]) => (
          <Link
            key={q}
            href={url(q)}
            aria-current={q === queue ? "page" : undefined}
            className={q === queue ? "font-semibold text-fg underline" : "text-muted"}
          >
            {label}
          </Link>
        ))}
      </nav>
      {rows.length === 0 ? <p className="desk-empty">暂无订单</p> : null}

      <ul className="desk-order-list">
        {rows.map((o) => {
          const status = STATUS_LABEL[o.status] ?? { label: o.status, tone: "neutral" as const };
          return (
            <li key={o.id}>
              <details className="desk-order" open={queue ? true : undefined}>
                <summary className="desk-order-line">
                  <span className="desk-identity">
                    <strong className="data">{o.orderNo}</strong>
                    <span>{o.email}</span>
                  </span>
                  <span className="data"><OrderTime value={o.createdAt} /></span>
                  <strong className="data desk-amount">{formatMoney(o.totalCents)}</strong>
                  <Badge tone={status.tone} live={o.status === "pending" || o.status === "paid"}>
                    {status.label}
                  </Badge>
                  <span className="desk-fold" aria-hidden="true" />
                </summary>
                <div className="desk-order-body space-y-3">
                  {o.note ? <p className="text-sm text-muted">买家备注：{o.note}</p> : null}

                  {o.status === "reconciling" ? (
                    <div className="flex flex-wrap gap-2">
                      <AdminForm
                        action={resolveReconcilingAction}
                        csrf={csrf}
                        submitLabel="确认到账并交付"
                        variant="danger"
                        inline
                        confirmText="确认已在网关后台核实该订单到账？确认后将发放卡密并创建人工交付任务。"
                      >
                        <input type="hidden" name="orderNo" value={o.orderNo} />
                        <input type="hidden" name="asPaid" value="1" />
                      </AdminForm>
                      <AdminForm
                        action={resolveReconcilingAction}
                        csrf={csrf}
                        submitLabel="网关无此交易，关闭"
                        variant="danger"
                        inline
                        confirmText="确认网关无此交易？订单将关闭，占用的卡密会退回库存。"
                      >
                        <input type="hidden" name="orderNo" value={o.orderNo} />
                        <input type="hidden" name="asPaid" value="0" />
                      </AdminForm>
                    </div>
                  ) : null}

                  {o.status === "pending" ? (
                    <AdminForm
                      action={closeOrderAction}
                      csrf={csrf}
                      submitLabel="关闭订单"
                      variant="danger"
                      inline
                      confirmText="确认关闭该待支付订单？占用的卡密将退回库存，订单不可恢复。"
                    >
                      <input type="hidden" name="orderNo" value={o.orderNo} />
                    </AdminForm>
                  ) : null}

                  {o.status === "paid" && o.lines.some((l) => l.fulfillmentType === "auto" && !l.receipt) ? (
                    <AdminForm
                      action={retryDeliveryAction}
                      csrf={csrf}
                      submitLabel="重试发卡"
                      variant="outline"
                      inline
                    >
                      <input type="hidden" name="orderNo" value={o.orderNo} />
                    </AdminForm>
                  ) : null}

                  {o.lines.map((line) => (
                    <div key={line.id} className="border-t border-line py-2 text-sm">
                      <p>
                        {line.productName} · {line.skuName} <span className="data">× {line.quantity}</span>
                      </p>
                      {line.receipt ? (
                        <details className="faq-item">
                          <summary className="summary-sm">查看已交付内容</summary>
                          <pre className="data whitespace-pre-wrap break-all p-2">{line.receipt.content}</pre>
                          {line.receipt.batches.length > 0 && (
                            <p className="text-xs text-muted">
                              导入批次 · <span className="data">{line.receipt.batches.join("、")}</span>
                            </p>
                          )}
                        </details>
                      ) : (
                        <p className="text-xs text-muted">
                          {line.fulfillmentType === "manual" ? "人工交付" : "卡密交付"} ·{" "}
                          {o.paidAt ? "待处理" : "未交付"}
                        </p>
                      )}
                    </div>
                  ))}
                  {o.exceptions.map((payment) => (
                    <section key={payment.id} className="space-y-2 border-t border-line py-3">
                      <p className="text-sm">
                        迟到款 · <span className="data break-all">{payment.providerRef}</span> ·{" "}
                        {payment.reviewedAt ? "已核对" : "待核款"}
                      </p>
                      {payment.reviewedAt && (
                        <div className="space-y-1 text-sm">
                          <p className="data text-muted"><OrderTime value={payment.reviewedAt} /></p>
                          {payment.review && <p className="whitespace-pre-wrap break-all">{payment.review.actor} · {payment.review.note}</p>}
                        </div>
                      )}
                      {!payment.reviewedAt && (
                        <AdminForm
                          action={reviewLatePayment}
                          csrf={csrf}
                          submitLabel="登记核款结果"
                          variant="outline"
                        >
                          <input type="hidden" name="paymentId" value={payment.id} />
                          <label className="block text-sm">
                            处理记录
                            <input
                              name="resolution"
                              required
                              maxLength={400}
                              className="mt-1 block w-full rounded-sm border border-line-strong bg-surface-2 px-3 py-2"
                            />
                          </label>
                        </AdminForm>
                      )}
                    </section>
                  ))}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
      <nav aria-label="订单分页" className="desk-pager">
        {page > 1 && <Link href={url(queue, page - 1)}>上一页</Link>}
        {more && <Link href={url(queue, page + 1)}>下一页</Link>}
      </nav>
    </div>
  );
}
