import { Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Field, Input, Money, Notice, Skeleton, isApiError, errorMessage, unwrap } from "@liteshop/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Lock, ShoppingCart } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Turnstile } from "../components/turnstile";
import { api, ensureSession, useSession, useSite } from "../lib/api";
import { cart } from "../lib/cart";
import { finishCheckout, idempotencyKeyFor, loadDraft, saveCredentials, saveDraft } from "../lib/storage";
import { lineProblem, useQuotedCart } from "./cart";

/** 这些错误意味着购物车里的价格、库存或资料要求已经过时，需要重新报价。 */
const STALE_CART_CODES = ["PRICE_CHANGED", "OUT_OF_STOCK", "PRODUCT_UNAVAILABLE", "FIELDS_CHANGED"] as const;

export function CheckoutPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: site } = useSite();
  const { data: session } = useSession();
  const { lines, quote, ready, purchasable, totalCents } = useQuotedCart();

  const [draft, setDraft] = useState(loadDraft);
  const [humanToken, setHumanToken] = useState("");
  const [turnstileRound, setTurnstileRound] = useState(0);
  const [formError, setFormError] = useState("");

  useEffect(() => saveDraft(draft), [draft]);

  // 会员下单默认用账号邮箱，仍可改成别的收货邮箱。
  const [emailTouched, setEmailTouched] = useState(false);
  const email = draft.email || (!emailTouched && session?.authenticated ? (session.email ?? "") : "");
  const setInput = (skuId: number, field: string, value: string) =>
    setDraft((d) => ({ ...d, inputs: { ...d.inputs, [skuId]: { ...d.inputs[skuId], [field]: value } } }));

  const submit = useMutation({
    mutationFn: async () => {
      await ensureSession();
      const items = lines.map((l) => {
        const fields = l.sku?.inputFields ?? [];
        const values = Object.fromEntries(fields.map((f) => [f, (draft.inputs[l.skuId]?.[f] ?? "").trim()]));
        return {
          skuId: l.skuId,
          quantity: l.quantity,
          unitPriceCents: l.sku?.priceCents ?? 0,
          ...(fields.length ? { inputValues: values } : {}),
        };
      });
      const body = { email: email.trim(), items, ...(humanToken ? { humanToken } : {}) };
      const key = idempotencyKeyFor(JSON.stringify({ email: body.email.toLowerCase(), items }));
      const result = await unwrap(api.POST("/api/shop/checkout", { params: { header: { "Idempotency-Key": key } }, body }));
      return { result, email: body.email };
    },
    onSuccess: ({ result, email: orderEmail }) => {
      if (result.queryPassword) saveCredentials(result.orderNo, { email: orderEmail, password: result.queryPassword });
      finishCheckout();
      cart.clear();
      void navigate({ to: "/pay/$orderNo", params: { orderNo: result.orderNo }, replace: true });
    },
    onError: (error) => {
      // Turnstile 令牌一次有效，失败后必须换新的。
      setHumanToken("");
      setTurnstileRound((n) => n + 1);
      if (isApiError(error, "RECEIPT_UNAVAILABLE") && error.meta.orderNo) {
        // 订单其实已经创建成功，只是查单密码不再回显。
        finishCheckout();
        cart.clear();
        void navigate({ to: "/pay/$orderNo", params: { orderNo: error.meta.orderNo }, replace: true });
        return;
      }
      if (isApiError(error, "CHECKOUT_CONFLICT")) finishCheckout();
      if (isApiError(error) && (STALE_CART_CODES as readonly string[]).includes(error.code)) {
        void queryClient.invalidateQueries({ queryKey: ["quote"] });
      }
      setFormError(errorMessage(error, "下单失败，请稍后再试"));
    },
  });

  if (lines.length === 0) {
    return (
      <EmptyState
        icon={<ShoppingCart />}
        title="没有待结算的商品"
        action={<Button asChild><Link to="/">去逛逛</Link></Button>}
        className="py-24"
      />
    );
  }

  const needsHuman = Boolean(site?.turnstileSiteKey);
  const paymentReady = site?.paymentReady !== false;
  const canSubmit = purchasable && paymentReady && (!needsHuman || humanToken !== "");

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || submit.isPending) return;
    setFormError("");
    submit.mutate();
  };

  return (
    <form onSubmit={onSubmit} className="animate-fade-up space-y-6">
      <h1 className="text-2xl font-bold tracking-tight text-foreground">确认订单</h1>
      {!paymentReady && <Notice tone="danger">店铺暂未开通收款，暂时无法下单。</Notice>}
      {quote.isError && (
        <Notice tone="danger" action={<Button size="sm" variant="outline" onClick={() => quote.refetch()}>重试</Button>}>
          {errorMessage(quote.error, "价格与库存加载失败，请稍后再试")}
        </Notice>
      )}

      <div className="grid items-start gap-6 lg:grid-cols-[1fr_22rem]">
        <div className="space-y-6">
          <Card>
            <CardHeader><CardTitle>收货邮箱</CardTitle></CardHeader>
            <CardContent>
              <Field label="邮箱" required hint="卡密与订单通知会发送到这个邮箱；游客查单也需要它。">
                <Input
                  type="email"
                  name="email"
                  autoComplete="email"
                  required
                  maxLength={254}
                  value={email}
                  onChange={(e) => { setEmailTouched(true); setDraft((d) => ({ ...d, email: e.target.value })); }}
                  placeholder="you@example.com"
                />
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>商品清单</CardTitle></CardHeader>
            <CardContent className="divide-y divide-border p-0">
              {!ready && !quote.isError && <div className="p-5"><Skeleton className="h-16" /></div>}
              {ready && lines.map((line) => {
                const problem = lineProblem(line);
                const fields = line.sku?.inputFields ?? [];
                return (
                  <div key={line.skuId} className="space-y-3 px-5 py-4">
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-foreground">{line.sku?.productName ?? "商品已下架"}</p>
                        {line.sku && (
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {line.sku.skuName} · <Money cents={line.sku.priceCents} /> × {line.quantity}
                          </p>
                        )}
                        {problem && <p role="alert" className="mt-1 text-xs font-medium text-destructive">{problem}</p>}
                      </div>
                      {line.sku && <Money cents={line.sku.priceCents * line.quantity} className="shrink-0 text-sm font-semibold" />}
                    </div>
                    {fields.length > 0 && (
                      <div className="grid gap-3 sm:grid-cols-2">
                        {fields.map((field) => (
                          <Field key={field} label={field} required>
                            <Input
                              required
                              maxLength={200}
                              value={draft.inputs[line.skuId]?.[field] ?? ""}
                              onChange={(e) => setInput(line.skuId, field, e.target.value)}
                            />
                          </Field>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </div>

        <Card className="lg:sticky lg:top-20">
          <CardContent className="space-y-4 p-5">
            <div className="flex items-baseline justify-between">
              <span className="text-sm text-muted-foreground">应付金额</span>
              <Money cents={totalCents} className="text-2xl font-bold" />
            </div>
            {needsHuman && <Turnstile siteKey={site!.turnstileSiteKey!} onToken={setHumanToken} resetKey={turnstileRound} />}
            {formError && <Notice tone="danger">{formError}</Notice>}
            {ready && !purchasable && (
              <Notice action={<Button asChild size="xs" variant="outline"><Link to="/cart">修改购物车</Link></Button>}>
                部分商品暂时无法购买。
              </Notice>
            )}
            <Button type="submit" size="lg" className="w-full" disabled={!canSubmit} loading={submit.isPending}>
              <Lock className="h-4 w-4" />
              提交订单并付款
            </Button>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              提交后库存会为你保留到支付截止时间。{!session?.authenticated && "游客订单凭订单号、邮箱和查单密码查询，下单后请妥善保存。"}
            </p>
          </CardContent>
        </Card>
      </div>
    </form>
  );
}
