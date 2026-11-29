"use client";

import Link from "next/link";
import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { checkoutAction, quoteCartAction, type CheckoutResult, type CheckoutSuccess } from "@/actions/shop";
import { EmptyCart } from "./counter";
import { useCart } from "./cart";
import { TurnstileWidget } from "./turnstile-widget";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input, Label, Textarea } from "@/components/ui/input";
import { formatMoney } from "@/lib/money";
import { checkoutRequestIdentity } from "@/lib/checkout-request";
import type { TurnstileClientConfig } from "@/server/settings";
import type { Buyer } from "@/server/buyers";

/**
 * 结算页：购物车明细 + 邮箱 + 人机验证 → 创建订单。
 * 金额由服务端按商品表重算；支付走 LitePay 收银台（USD，USDT/USDC）。
 */
export function CheckoutClient({
  human,
  gatewayReady,
  buyer,
}: {
  human: TurnstileClientConfig;
  gatewayReady: boolean;
  buyer: Buyer | null;
}) {
  const { items: cart, setQuantity, remove, removePurchased } = useCart();
  const selection = cart
    .map((row) => row.skuId)
    .sort((a, b) => a - b)
    .join(",");
  const [quote, setQuote] = useState<{
    selection: string;
    attempt: number;
    rows: Awaited<ReturnType<typeof quoteCartAction>>;
    failed?: boolean;
  }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!selection) return;
    let active = true;
    quoteCartAction(selection.split(",").map(Number)).then(
      (rows) => {
        if (active) setQuote({ selection, attempt, rows });
      },
      () => {
        if (active) setQuote({ selection, attempt, rows: [], failed: true });
      }
    );
    return () => {
      active = false;
    };
  }, [selection, attempt]);
  const ready = quote?.selection === selection && quote.attempt === attempt && !quote.failed;
  const items = cart.map((row) => {
    const sku = quote?.rows.find((sku) => sku.id === row.skuId);
    return sku
      ? {
          ...row,
          stock: sku.stock,
          name: sku.productName,
          skuName: sku.name,
          priceCents: sku.priceCents,
          fulfillmentType: sku.fulfillmentType,
          inputFields: sku.inputFields,
        }
      : { ...row, stock: 0 };
  });
  const pendingKey = useRef({ signature: "", key: "" });
  const [state, formAction, pending] = useActionState(
    async (prev: CheckoutResult | null, form: FormData): Promise<CheckoutResult> => {
      const lines = items.map((row) => ({
        skuId: row.skuId,
        quantity: row.quantity,
        inputValues: Object.fromEntries(
          row.inputFields.map((field, index) => [
            field,
            String(form.get(`field-${row.skuId}-${index}`) ?? "").trim(),
          ])
        ),
        unitPriceCents: row.priceCents,
      }));
      form.set("buyerId", String(buyer?.id ?? ""));
      form.set("items", JSON.stringify(lines));
      const payload = checkoutRequestIdentity(buyer?.id ?? null, String(form.get("email") ?? ""),
        String(form.get("note") ?? ""), lines);
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
      const signature = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        ""
      );
      const storageKey = `liteshop_checkout_${signature}`;
      if (pendingKey.current.signature !== signature)
        pendingKey.current = { signature, key: crypto.randomUUID() };
      // 页面刷新或网络中断后，重发相同结算请求时复用该标签页的幂等键。
      try {
        pendingKey.current.key = sessionStorage.getItem(storageKey) || pendingKey.current.key;
        sessionStorage.setItem(storageKey, pendingKey.current.key);
      } catch {
        /* 私密浏览时复用当前组件中的幂等键。 */
      }
      form.set("checkoutKey", pendingKey.current.key);
      let result: CheckoutResult;
      try {
        result = await checkoutAction(prev, form);
      } catch {
        return { ok: false, message: "未收到结算回执，请保留当前下单信息，再次提交以查询结果。" };
      }
      if (result.refreshQuote) setAttempt((n) => n + 1);
      return result;
    },
    null
  );

  const receipt = state?.ok ? state.data : undefined;
  const handledReceipt = useRef<string | null>(null);
  useEffect(() => {
    if (!receipt || handledReceipt.current === receipt.orderNo) return;
    handledReceipt.current = receipt.orderNo;
    // 买家可能在响应返回前离开页面。仅在收据已展示并完成扣车后释放重试凭据。
    const { signature, key } = pendingKey.current;
    const purchasedItems = receipt.purchasedItems;
    async function finish() {
      if (purchasedItems.length) await removePurchased(purchasedItems);
      const storageKey = `liteshop_checkout_${signature}`;
      try {
        if (sessionStorage.getItem(storageKey) === key) sessionStorage.removeItem(storageKey);
      } catch {
        /* 私密浏览只保留本组件中的凭据。 */
      }
      pendingKey.current = { signature: "", key: "" };
    }
    void finish();
  }, [receipt, removePurchased]);
  const [cfToken, setCfToken] = useState("");
  const [verifyKey, setVerifyKey] = useState(0);

  // 提交失败后 token 已被 siteverify 消费：清空并重挂 widget 让买家重新验证
  // （渲染期调整模式：不在 effect 里同步 setState）
  const [lastState, setLastState] = useState(state);
  if (state !== lastState) {
    setLastState(state);
    if (state && !state.ok) {
      setCfToken("");
      setVerifyKey((k) => k + 1);
    }
  }

  if (state?.ok && state.data) {
    const d: CheckoutSuccess = state.data;
    return (
      <div className="counter-ticket">
        <section className="counter-panel space-y-5">
          <h2 className="counter-heading">{state.message}</h2>
          <dl className="counter-ledger">
            <div>
              <dt>订单号</dt>
              <dd className="data select-all">{d.orderNo}</dd>
            </div>
            <div>
              <dt>应付金额</dt>
              <dd className="counter-amount">{d.totalDisplay}</dd>
            </div>
          </dl>
          <p className="text-sm text-muted">
            {d.purchasedItems.length ? "本单商品已从购物车扣除。" : "本单商品已保留在购物车。"}
          </p>
        </section>
        <aside className="counter-stub counter-summary">
          <h3 className="counter-heading">查单密码</h3>
          <p className="data select-all rounded-sm border border-line-strong bg-surface py-4 text-center text-2xl tracking-[.2em]">
            {d.queryPassword}
          </p>
          <p className="text-sm text-muted">
            {buyer
              ? "本单已保存到会员账户。游客查询时需提供下单邮箱、订单号和查单密码。"
              : "密码仅在此显示。请连同订单号一起保存，用于查询交付和申请售后。"}
          </p>
          <CopyButton
            text={`订单号：${d.orderNo}\n查单密码：${d.queryPassword}`}
            label="复制订单号和查单密码"
            className="w-full"
          />
          {d.paymentUrl ? (
            <a href={d.paymentUrl} className="counter-primary">
              前往收银台付款 <span aria-hidden>→</span>
            </a>
          ) : (
            <p className="text-sm text-muted">
              <Link className="underline" href={`/pay/${d.orderNo}`}>
                查看订单状态
              </Link>
            </p>
          )}
        </aside>
      </div>
    );
  }

  if (items.length === 0) return <EmptyCart />;

  const total = items.reduce((acc, i) => acc + i.priceCents * i.quantity, 0);

  return (
    <form method="post" onSubmit={(event) => {
      event.preventDefault();
      if (pending || !ready || items.length > 20) return;
      const form = new FormData(event.currentTarget);
      startTransition(() => formAction(form));
    }} className="counter-ticket">
      <section className="counter-panel">
        <h2 className="counter-heading">选购明细</h2>
        {quote?.failed && (
          <p role="alert" className="text-sm text-muted">
            读取最新规格失败。{" "}
            <Button type="button" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
              重新读取
            </Button>
          </p>
        )}
        {cart.length > 20 && <p role="alert">每单最多 20 种规格，请分开下单。</p>}
        <ul className="counter-order-list">
          {items.map((item) => (
            <li key={item.skuId} className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {item.name} · {item.skuName}
                </p>
                <p className="mt-1 text-xs text-muted">
                  {item.fulfillmentType === "auto" ? "自动发卡" : "人工交付"}
                  {ready && item.quantity > item.stock
                    ? ` · 当前可售 ${item.stock} 件。首次购买请调整数量，已提交过可重试原订单。`
                    : ""}
                </p>
                <p className="mt-1 font-mono text-xs text-muted">
                  <span className="data">{formatMoney(item.priceCents)}</span> × {item.quantity}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  max={99}
                  value={item.quantity}
                  onChange={(e) => setQuantity(item.skuId, Number(e.target.value) || 1)}
                  aria-label={`${item.name} · ${item.skuName} 数量`}
                  className="w-20"
                />
                <Button type="button" variant="ghost" onClick={() => remove(item.skuId)}>
                  移除
                </Button>
              </div>
              {quote?.selection === selection && item.inputFields.length > 0 && (
                <fieldset className="w-full space-y-2">
                  <legend className="text-sm">交付所需信息</legend>
                  {item.inputFields.map((field, index) => {
                    const id = `field-${item.skuId}-${index}`;
                    return (
                      <div key={field}>
                        <Label htmlFor={id}>{field}（必填）</Label>
                        <Input id={id} name={id} maxLength={500} required autoComplete="off" />
                      </div>
                    );
                  })}
                </fieldset>
              )}
            </li>
          ))}
        </ul>

        <div className="space-y-5 border-t border-dashed border-line-strong pt-6">
          <h2 className="counter-heading">联系信息</h2>
          <div className="space-y-1.5">
            <Label htmlFor="co-email">下单邮箱</Label>
            <Input
              id="co-email"
              name="email"
              autoComplete="email"
              type="email"
              defaultValue={buyer?.email}
              readOnly={!!buyer}
              required
              placeholder="you@example.com"
            />
            <p className="text-xs leading-5 text-muted">
              {buyer ? "本订单将保存到当前会员账户。" : "请保存此邮箱，用于查询订单和交付内容。"}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="co-note">备注（可选）</Label>
            <Textarea
              id="co-note"
              name="note"
              maxLength={500}
              rows={2}
              placeholder="如有需要补充的信息可填在此处"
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
                  如验证组件加载失败，仍可直接提交（下单频率限制保持生效）。
                </p>
              ) : null}
            </div>
          ) : null}

          {!gatewayReady ? (
            <p className="rounded-sm border border-tint-red-fg/25 bg-tint-red px-3 py-2 text-sm text-tint-red-fg">
              收款通道暂不可用。已提交过的订单可用原信息重试，取回订单回执。
            </p>
          ) : null}
        </div>
      </section>

      <aside className="counter-stub">
        <div className="counter-summary lg:sticky lg:top-24">
          <h2 className="counter-heading">订单摘要</h2>
          <ul className="space-y-2 text-sm">
            {items.map((item) => (
              <li key={item.skuId} className="flex justify-between gap-4">
                <span className="min-w-0 text-muted">
                  {item.name} · {item.skuName} × {item.quantity}
                </span>
                <span>
                  <span className="data">{formatMoney(item.priceCents * item.quantity)}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="flex items-baseline justify-between border-t border-line pt-4">
            <span className="text-sm text-muted">应付金额</span>
            <span className="counter-amount">
              <span className="data">{formatMoney(total)}</span>
            </span>
          </div>
          <dl className="space-y-2 border-t border-line pt-4 text-xs text-muted">
            <div className="flex justify-between gap-4">
              <dt>计价币种</dt>
              <dd className="font-mono">USD</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt>收款方式</dt>
              <dd>LitePay 收银台</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt>发货方式</dt>
              <dd>
                {[
                  ...new Set(
                    items.map((item) => (item.fulfillmentType === "auto" ? "自动发卡" : "人工交付"))
                  ),
                ].join(" / ")}
              </dd>
            </div>
          </dl>
          <Button
            type="submit"
            disabled={pending || !ready || items.length > 20}
            className="w-full"
          >
            {pending ? "正在创建订单…" : !ready ? "正在核对规格…" : `提交订单 · ${formatMoney(total)}`}
          </Button>
          <p className="text-center text-xs leading-5 text-muted">
            提交后请保存订单号和查单密码，再前往 LitePay 收银台付款。如需售后，请在订单详情中提交申请。
          </p>
        </div>
      </aside>
    </form>
  );
}
