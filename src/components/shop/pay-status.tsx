"use client";

import { useActionState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { cancelOrderAction, resumePaymentAction } from "@/actions/shop";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Flash } from "@/components/admin/flash-view";

/** 待支付页：状态轮询 + 重新发起支付 / 取消订单（都要下单邮箱 + 查单密码） */
export function PayStatusActions({
  orderNo,
  status,
  paymentUrl,
}: {
  orderNo: string;
  status: string;
  paymentUrl: string | null;
}) {
  const router = useRouter();

  useEffect(() => {
    if (!["pending", "paid", "reconciling"].includes(status)) return;
    const refresh = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const timer = setInterval(refresh, 5000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router, status]);

  const [cancelState, cancelAction, cancelPending] = useActionState(cancelOrderAction, null);
  const [resumeState, resumeAction, resumePending] = useActionState(resumePaymentAction, null);

  useEffect(() => {
    if (resumeState?.ok || cancelState?.ok) router.refresh();
  }, [router, resumeState, cancelState]);

  if (status !== "pending") return null;

  return (
    <div className="space-y-4">
      {paymentUrl ? (
        <a href={paymentUrl} className="counter-primary w-full">
          继续付款
        </a>
      ) : null}

      {resumeState ? (
        <Flash
          ok={resumeState.ok ? resumeState.message : undefined}
          err={resumeState.ok ? undefined : resumeState.message}
        />
      ) : null}

      <details className="faq-item rounded-sm border border-line px-4">
        <summary>遇到支付问题或取消订单</summary>
        <div className="space-y-5 pb-4">
          <form action={resumeAction} className="space-y-3 border-t border-line pt-4"
            onReset={(event) => { if (resumeState && !resumeState.ok) event.preventDefault(); }}>
            <input type="hidden" name="orderNo" value={orderNo} />
            <p className="text-xs leading-5 text-muted">
              如果收银台打不开，可验证下单邮箱和查单密码，获取当前可用的付款链接。
            </p>
            <BuyerFields idPrefix="pay" />
            <Button type="submit" variant="outline" disabled={resumePending} className="w-full">
              {resumePending ? "处理中…" : "获取付款链接"}
            </Button>
          </form>

          <form
            action={cancelAction}
            onReset={(event) => { if (cancelState && !cancelState.ok) event.preventDefault(); }}
            onSubmit={(event) => {
              if (!window.confirm("确认向网关申请取消此订单？")) event.preventDefault();
            }}
            className="space-y-3 border-t border-line pt-4"
          >
            <input type="hidden" name="orderNo" value={orderNo} />
            <BuyerFields idPrefix="cancel" />
            <Button type="submit" variant="danger" disabled={cancelPending} className="w-full">
              {cancelPending ? "处理中…" : "取消订单"}
            </Button>
            <p className="text-xs leading-5 text-muted">网关确认关闭后释放预留库存。</p>
          </form>

          {cancelState ? (
            <Flash
              ok={cancelState.ok ? cancelState.message : undefined}
              err={cancelState.ok ? undefined : cancelState.message}
            />
          ) : null}
        </div>
      </details>
    </div>
  );
}

function BuyerFields({ idPrefix }: { idPrefix: string }) {
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-email`}>下单邮箱</Label>
        <Input
          id={`${idPrefix}-email`}
          name="email"
          type="email"
          autoComplete="email"
          required
          placeholder="you@example.com"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-password`}>查单密码</Label>
        <Input
          id={`${idPrefix}-password`}
          name="password"
          type="password"
          required
          maxLength={8}
          autoComplete="current-password"
          placeholder="下单后显示的 8 位密码"
          className="font-mono uppercase placeholder:font-sans placeholder:normal-case"
        />
      </div>
    </>
  );
}
