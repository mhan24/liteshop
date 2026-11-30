"use client";

import { useActionState, useState } from "react";
import { queryOrderAction, type ActionResult, type QuerySuccess } from "@/actions/shop";
import { TurnstileWidget } from "./turnstile-widget";
import Link from "next/link";
import { CounterHeader } from "./counter";
import { BuyerForm } from "./buyer-form";
import { requestSupportAction } from "@/actions/buyer";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Badge, Input, Label } from "@/components/ui/input";
import { formatMoney } from "@/lib/money";
import type { TurnstileClientConfig } from "@/server/settings";

const STATUS_META: Record<string, { label: string; tone: "neutral" | "green" | "yellow" | "blue" }> = {
  pending: { label: "待支付", tone: "neutral" },
  paid: { label: "已付款，交付中", tone: "blue" },
  completed: { label: "已完成", tone: "green" },
  closed: { label: "已关闭", tone: "neutral" },
  reconciling: { label: "待核实", tone: "yellow" },
};

export function statusMeta(status: string) {
  return STATUS_META[status] ?? { label: status, tone: "neutral" as const };
}

const shopTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function OrderTime({ value }: { value: Date }) {
  return <time dateTime={value.toISOString()}>{`${shopTime.format(value)}（北京时间）`}</time>;
}

/** 订单查询表单 + 结果（订单号 + 邮箱 + 查单密码三因子） */
export function OrderQueryClient({ human }: { human: TurnstileClientConfig }) {
  const [cfToken, setCfToken] = useState("");
  const [verifyKey, setVerifyKey] = useState(0);
  const [state, formAction, pending] = useActionState(
    async (_previous: (Awaited<ReturnType<typeof queryOrderAction>> & { email: string }) | null, form: FormData) => {
      const email = String(form.get("email") ?? "");
      try {
        return { ...await queryOrderAction(form), email };
      } catch {
        return { ok: false, message: "未收到查单结果，请重新查询。", email };
      } finally {
        // 每次请求都可能已消费 token，包括成功查单和回执丢失。
        setCfToken("");
        setVerifyKey((key) => key + 1);
      }
    },
    null
  );

  return (
    <div className="space-y-8">
      <div className="counter-desk">
        <CounterHeader title="查询订单" href="/" back="商品目录">
          <p>填写订单号、下单邮箱和查单密码，查看交付内容与售后进度。</p>
          <nav className="counter-nav">
            <Link className="underline" href="/account">
              会员登录查单
            </Link>
          </nav>
        </CounterHeader>
        <form action={formAction} className="counter-stub counter-form-fields"
          onReset={(event) => { if (state && !state.ok) event.preventDefault(); }}>
          <div className="space-y-1.5">
            <Label htmlFor="q-orderNo">订单号</Label>
            <Input
              id="q-orderNo"
              name="orderNo"
              required
              placeholder="LS 开头的订单号"
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="q-email">下单邮箱</Label>
            <Input id="q-email" name="email" type="email" required placeholder="you@example.com" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="q-password">查单密码</Label>
            <Input
              id="q-password"
              name="password"
              type="password"
              autoComplete="off"
              required
              maxLength={8}
              placeholder="下单后显示的 8 位密码"
              className="font-mono uppercase tracking-[0.2em] placeholder:font-sans placeholder:normal-case placeholder:tracking-normal"
            />
          </div>

          {state && !state.ok ? (
            <p
              role="alert"
              className="rounded-sm border border-tint-red-fg/25 bg-tint-red px-3 py-2 text-sm text-tint-red-fg"
            >
              {state.message}
            </p>
          ) : null}

          {human.enabled ? (
            <div className="space-y-1.5">
              <Label>人机验证</Label>
              <TurnstileWidget key={verifyKey} siteKey={human.siteKey} onToken={setCfToken} />
              <input type="hidden" name="cfToken" value={cfToken} />
              {human.fallback ? (
                <p className="text-xs text-muted">
                  如验证组件加载失败，仍可直接查询（查询频率限制保持生效）。
                </p>
              ) : null}
            </div>
          ) : null}

          <Button
            type="submit"
            variant={state?.ok && state.data ? "outline" : "default"}
            disabled={pending}
            className="w-full"
          >
            {pending ? "查询中…" : "查询"}
          </Button>
        </form>
      </div>

      {state?.ok && state.data ? <QueryResult key={state.data.order.orderNo} data={state.data} guestEmail={state.email} /> : null}
    </div>
  );
}

export function QueryResult({
  data,
  member = false,
  guestEmail,
}: {
  data: QuerySuccess;
  member?: boolean;
  guestEmail?: string;
}) {
  const { order, totalDisplay } = data;
  const status = statusMeta(order.status);
  const [submitted, setSubmitted] = useState<QuerySuccess["order"]["items"][number]["cases"]>([]);
  async function submitSupport(_: ActionResult | null, form: FormData) {
    const result = await requestSupportAction(null, form);
    if (!member && result.data) {
      const opened = { ...result.data, events: [] };
      setSubmitted((previous) => [...previous.filter((c) => c.itemId !== opened.itemId), opened]);
    }
    return { ok: result.ok, message: result.message };
  }
  const items = order.items.map((item) => {
    const opened = submitted.find((c) => c.itemId === item.id);
    if (!opened || item.cases.some((c) => c.id >= opened.id)) return item;
    return { ...item, cases: [...item.cases, opened] };
  });

  return (
    <section className="counter-sheet space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-dashed border-line-strong pb-4">
        <div>
          <p className="text-xs text-muted">订单号</p>
          <p className="data text-lg">{order.orderNo}</p>
        </div>
        <Badge tone={status.tone} live={order.status === "pending" || order.status === "paid"}>
          {status.label}
        </Badge>
      </header>

      <dl className="counter-ledger text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-muted">金额</dt>
          <dd className="counter-amount">{totalDisplay}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted">下单时间</dt>
          <dd className="data"><OrderTime value={order.createdAt} /></dd>
        </div>
        {order.completedAt ? (
          <div className="flex justify-between gap-4">
            <dt className="text-muted">完成时间</dt>
            <dd className="data"><OrderTime value={order.completedAt} /></dd>
          </div>
        ) : null}
      </dl>

      {!member && <p role="status" className="sr-only">{submitted.length > 0 && `售后申请 #${submitted.at(-1)!.id} 已提交。`}</p>}
      <ul className="divide-y divide-line rounded-sm border border-line">
        {items.map((item) => (
          <li key={item.id} className="space-y-3 px-4 py-4 text-sm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <strong>{item.productName}</strong>
                <p className="text-muted">
                  {item.skuName} × <span className="data">{item.quantity}</span>
                </p>
              </div>
              <span className="data">{formatMoney(item.lineTotalCents)}</span>
            </div>
            <p className="text-muted">
              {item.fulfillmentType === "auto" ? "自动发卡" : "人工交付"} ·{" "}
              {item.fulfillmentStatus === "delivered" ? "已交付" : "待交付"}
            </p>
            {Object.entries(item.inputValues).map(([k, v]) => (
              <p key={k} className="break-all">
                {k} · {v}
              </p>
            ))}
            {item.deliveryContent && (
              <div className="space-y-2">
                <pre className="data whitespace-pre-wrap break-all rounded-sm border border-line bg-sunken p-3">
                  {item.deliveryContent}
                </pre>
                <CopyButton text={item.deliveryContent} label="复制交付内容" />
              </div>
            )}
            {item.cases.map((c) => (
              <section key={c.id} className="space-y-2 rounded-sm border border-line p-3">
                <h3 className="font-medium">
                  售后 <span className="data">#{c.id}</span> · {c.status === "open" ? "处理中" : "已关闭"}
                </h3>
                <p className="whitespace-pre-wrap break-all">{c.reason}</p>
                {c.events.map((e) => (
                  <div key={e.id} className="space-y-1 border-t border-line pt-2">
                    <p className="text-xs text-muted">
                      {
                        {
                          reply: "客服回复",
                          supplement: "补发内容",
                          refund: "已登记线下退款",
                          close: "关闭说明",
                        }[e.action]
                      }{" "}
                      {e.refundCents !== null && <span className="data">{formatMoney(e.refundCents)}</span>} ·{" "}
                      <OrderTime value={e.createdAt} />
                    </p>
                    <p
                      className={
                        e.action === "supplement"
                          ? "data whitespace-pre-wrap break-all"
                          : "whitespace-pre-wrap break-all"
                      }
                    >
                      {e.message}
                    </p>
                    {e.action === "supplement" && <CopyButton text={e.message} label="复制补发内容" />}
                  </div>
                ))}
              </section>
            ))}
            {(order.status === "paid" || order.status === "completed") &&
              !item.cases.some((c) => c.status === "open") && (
                <details>
                  <summary className="cursor-pointer text-muted">申请售后</summary>
                  <div className="mt-3">
                    <BuyerForm action={submitSupport} label="提交售后申请" secondary>
                      <input type="hidden" name="orderNo" value={order.orderNo} />
                      <input type="hidden" name="itemId" value={item.id} />
                      <input type="hidden" name="lastCaseId" value={item.cases.at(-1)?.id ?? 0} />
                      {!member && (
                        <div>
                          <input type="hidden" name="email" value={guestEmail ?? ""} />
                          <Label htmlFor={`support-pwd-${item.id}`}>请再次输入查单密码</Label>
                          <Input
                            id={`support-pwd-${item.id}`}
                            name="password"
                            type="password"
                            autoComplete="off"
                            required
                            maxLength={8}
                            className="data"
                          />
                        </div>
                      )}
                      <div>
                        <Label htmlFor={`reason-${item.id}`}>问题说明</Label>
                        <Input id={`reason-${item.id}`} name="reason" required maxLength={1000} />
                      </div>
                    </BuyerForm>
                  </div>
                </details>
              )}
          </li>
        ))}
      </ul>
      {order.status === "pending" && order.paymentUrl ? (
        <a
          href={order.paymentUrl}
          className="inline-flex h-10 w-full items-center justify-center rounded-sm bg-accent text-sm font-medium text-accent-fg transition-colors hover:bg-accent-hover active:scale-[0.98]"
        >
          继续付款
        </a>
      ) : null}

      {order.status === "closed" ? (
        <p className="rounded-sm border border-line bg-surface-2 px-4 py-3 text-xs leading-5 text-muted">
          订单已关闭，已释放预留库存。如需购买，请重新下单。
        </p>
      ) : null}
    </section>
  );
}
