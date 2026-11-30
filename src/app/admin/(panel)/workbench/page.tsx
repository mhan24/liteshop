import { DeskHeading } from "@/components/admin/desk-heading";
import Link from "next/link";
import { AdminForm } from "@/components/admin/admin-form";
import { Input, Label, Textarea } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { processWorkbenchAction } from "@/actions/workbench";
import { requireAdminPageSession } from "@/server/admin-auth";
import { supportActionLabels, workbenchData } from "@/server/support";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";

type Action = "fulfill" | keyof typeof supportActionLabels;
const labels = {
  fulfill: "确认交付",
  reply: "回复买家",
  supplement: "补发交付内容",
  close: "关闭工单",
  refund: "登记线下退款",
};
function Operation({
  action,
  id,
  csrf,
  orderNo,
  lastEventId,
}: {
  action: Action;
  id: number;
  csrf: string;
  orderNo?: string;
  lastEventId?: number;
}) {
  const danger = action !== "reply";
  const input = `${action}-${id}`;
  return (
    <details className="desk-disclosure">
      <summary className="cursor-pointer py-2 text-sm font-medium">{labels[action]}</summary>
      <AdminForm
        csrf={csrf}
        action={processWorkbenchAction}
        submitLabel={labels[action]}
        variant={danger ? "danger" : "outline"}
        confirmText={
          danger
            ? action === "refund"
              ? "确认已在线下完成退款？登记将写入售后记录并关闭工单。"
              : `确认${labels[action]}？买家将可查看此次处理结果。`
            : undefined
        }
      >
        <input type="hidden" name="kind" value={action} />
        <input type="hidden" name="id" value={id} />
        {lastEventId !== undefined && <input type="hidden" name="lastEventId" value={lastEventId} />}
        {orderNo && <input type="hidden" name="orderNo" value={orderNo} />}
        {action === "refund" && (
          <>
            <div>
              <Label htmlFor={input + "amount"}>实际已退金额（USD）</Label>
              <Input id={input + "amount"} name="amount" required inputMode="decimal" className="data" />
            </div>
            <div>
              <Label htmlFor={input + "ref"}>外部退款流水号</Label>
              <Input id={input + "ref"} name="reference" required maxLength={200} className="data" />
            </div>
          </>
        )}
        <div>
          <Label htmlFor={input}>
            {action === "fulfill" || action === "supplement" ? "交付给买家的内容" : "买家可见的处理说明"}
          </Label>
          <Textarea id={input} name="message" required maxLength={8000} rows={3} />
        </div>
      </AdminForm>
    </details>
  );
}

export default async function WorkbenchPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; page?: string; manualPage?: string }>;
}) {
  const session = await requireAdminPageSession();
  const query = await searchParams;
  const closed = query.tab === "closed";
  const pageNumber = (value?: string) => Math.max(1, Math.min(100000, Math.floor(Number(value) || 1)));
  const page = pageNumber(query.page);
  const manualPage = pageNumber(query.manualPage);
  const { manual, cases } = await workbenchData(closed, (page - 1) * 20, (manualPage - 1) * 50);
  const path = `${env.ADMIN_PATH}/workbench`;
  function queueUrl(section: "support" | "manual", next: number, tabClosed = closed) {
    const params = new URLSearchParams({
      tab: tabClosed ? "closed" : "open",
      page: String(section === "support" ? next : page),
      manualPage: String(section === "manual" ? next : manualPage),
    });
    return `${path}?${params}#${section}`;
  }
  return (
    <div className="desk-page">
      <DeskHeading title="交付与售后" />
      <nav className="desk-index" aria-label="本页任务">
        <a href="#manual">待人工交付</a>
        <a href="#support">售后工单</a>
      </nav>
      <div className="desk-queues">
        <section id="manual" className="desk-queue">
          <h2 className="text-lg font-semibold">待人工交付</h2>
          {!manual.length && <p className="desk-empty">{manualPage > 1 ? "本页暂无待交付明细。" : "所有已付款的人工明细都已交付。"}</p>}
          {manual.slice(0, 50).map(({ orderNo, item }) => (
            <Card key={item.id} className="desk-case space-y-2">
              <p className="data text-sm text-muted">{orderNo}</p>
              <h3 className="font-semibold">
                {item.productName} · {item.skuName} × <span className="data">{item.quantity}</span>
              </h3>
              {Object.entries(item.inputValues).map(([k, v]) => (
                <p key={k} className="break-all text-sm">
                  {k} · {v}
                </p>
              ))}
              <Operation action="fulfill" id={item.id} orderNo={orderNo} csrf={session.csrf} />
            </Card>
          ))}
          {(manualPage > 1 || manual.length > 50) && (
            <nav className="desk-pager" aria-label="人工交付分页">
              {manualPage > 1 && <Link href={queueUrl("manual", manualPage - 1)}>上一页</Link>}
              {manual.length > 50 && <Link href={queueUrl("manual", manualPage + 1)}>下一页</Link>}
            </nav>
          )}
        </section>
        <section id="support" className="desk-queue">
          <h2 className="text-lg font-semibold">售后工单</h2>
          <nav className="desk-tabs" aria-label="售后状态">
            <Link href={queueUrl("support", 1, false)} aria-current={!closed ? "page" : undefined}>
              待处理
            </Link>
            <Link href={queueUrl("support", 1, true)} aria-current={closed ? "page" : undefined}>
              已关闭
            </Link>
          </nav>
          {!cases.length && <p className="desk-empty">暂无{closed ? "已关闭" : "待处理"}工单。</p>}
          {cases.slice(0, 20).map(({ support: c, name, sku, orderNo, events }) => (
            <Card key={c.id} className="desk-case space-y-2">
              <p className="data text-sm text-muted">
                #{c.id} · {orderNo}
              </p>
              <h3 className="font-semibold">
                {name} · {sku}
              </h3>
              <p className="whitespace-pre-wrap break-all text-sm">{c.reason}</p>
              {events.map((e) => (
                <div className="space-y-1 border-t border-line pt-2 text-sm" key={e.id}>
                  <p className="text-muted">
                    {supportActionLabels[e.action]} · {e.actor} ·{" "}
                    <span className="data">{e.createdAt.toLocaleString("zh-CN")}</span>
                  </p>
                  {e.refundCents !== null && (
                    <p className="data break-all">
                      {formatMoney(e.refundCents)} · {e.refundRef}
                    </p>
                  )}
                  <p className="whitespace-pre-wrap break-all">{e.message}</p>
                </div>
              ))}
              {!closed && (
                <div className="divide-y divide-line border-t border-line">
                  {(["reply", "supplement", "refund", "close"] as const)
                    .filter((action) => action !== "refund" || session.role === "owner")
                    .map((action) => <Operation key={action} action={action} id={c.id}
                      csrf={session.csrf} lastEventId={events.at(-1)?.id ?? 0} />)}
                </div>
              )}
            </Card>
          ))}
          <nav className="desk-pager" aria-label="工单分页">
            {page > 1 && (
              <Link href={queueUrl("support", page - 1)}>上一页</Link>
            )}
            {cases.length > 20 && (
              <Link href={queueUrl("support", page + 1)}>下一页</Link>
            )}
          </nav>
        </section>
      </div>
    </div>
  );
}
