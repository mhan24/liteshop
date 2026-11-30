import Link from "next/link";
import type { Metadata } from "next";
import { accountAction, claimOrderAction, logoutBuyerAction, requestCodeAction } from "@/actions/buyer";
import { BuyerForm } from "@/components/shop/buyer-form";
import { Input, Label } from "@/components/ui/input";
import { CounterHeader, CounterPage } from "@/components/shop/counter";
import { Button } from "@/components/ui/button";
import { buyerOrders, currentBuyer } from "@/server/buyers";
import { formatMoney } from "@/lib/money";

export const metadata: Metadata = { title: "买家账户", robots: { index: false, follow: false } };

function EmailField({ id }: { id: string }) {
  return (
    <div>
      <Label htmlFor={id}>邮箱</Label>
      <Input
        id={id}
        type="email"
        name="email"
        autoComplete="username"
        spellCheck={false}
        required
        maxLength={200}
      />
    </div>
  );
}
export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ mode?: string; page?: string }>;
}) {
  const query = await searchParams;
  const buyer = await currentBuyer();
  if (!buyer) {
    const mode = query.mode === "reset" || query.mode === "register" ? query.mode : "login";
    const title = { reset: "重置密码", register: "注册账户", login: "登录账户" }[mode];
    return (
      <CounterPage>
        <div className="counter-desk">
          <CounterHeader title={title} back="商品目录" href="/">
            <p>
              {mode === "login"
                ? "登录后可查看购买记录、领取交付内容，或认领同一邮箱下的游客订单。"
                : mode === "reset"
                  ? "先验证账户邮箱，再设置新密码。"
                  : "验证邮箱并设置密码，即可建立买家账户。"}
            </p>
            <nav className="counter-nav">
              {mode !== "login" && <Link href="/account">返回登录</Link>}
              {mode !== "register" && <Link href="/account?mode=register">注册账户</Link>}
              {mode !== "reset" && <Link href="/account?mode=reset">忘记密码</Link>}
            </nav>
          </CounterHeader>
          <div key={mode} className="counter-stub space-y-6">
            {mode !== "login" && (
              <section className="space-y-3 border-b border-dashed border-line-strong pb-5">
                <h2 className="font-semibold">验证邮箱</h2>
                <BuyerForm action={requestCodeAction} label="发送验证码" secondary>
                  <input type="hidden" name="purpose" value={mode} />
                  <EmailField id="verify-email" />
                </BuyerForm>
              </section>
            )}
            <div>
              <BuyerForm action={accountAction} label={title}>
                <input type="hidden" name="purpose" value={mode} />
                <EmailField id="account-email" />
                {mode !== "login" && (
                  <div>
                    <Label htmlFor="code">邮件中的验证码</Label>
                    <Input
                      id="code"
                      name="code"
                      required
                      maxLength={12}
                      autoComplete="one-time-code"
                      className="data"
                    />
                  </div>
                )}
                <div>
                  <Label htmlFor="password">{mode === "login" ? "密码" : "新密码（至少 12 个字符）"}</Label>
                  <Input
                    id="password"
                    type="password"
                    name="password"
                    autoComplete={mode === "login" ? "current-password" : "new-password"}
                    required
                    minLength={mode === "login" ? 1 : 12}
                    maxLength={128}
                  />
                </div>
              </BuyerForm>
            </div>
          </div>
        </div>
      </CounterPage>
    );
  }
  const page = Math.max(1, Math.min(100000, Math.floor(Number(query.page) || 1)));
  const orders = await buyerOrders(buyer.id, (page - 1) * 20);
  return (
    <CounterPage>
      <header className="counter-header flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1>我的订单</h1>
          <p className="mt-2 text-sm text-muted">{buyer.email}</p>
        </div>
        <form action={logoutBuyerAction}>
          <Button type="submit" variant="ghost">
            退出登录
          </Button>
        </form>
      </header>
      <div className="counter-ticket">
        <section className="counter-panel">
          <h2 className="counter-heading mb-4">购买记录</h2>
          <div className="divide-y divide-line">
            {orders.length ? (
              orders.slice(0, 20).map((o) => (
                <Link
                  key={o.orderNo}
                  href={`/account/orders/${o.orderNo}`}
                  className="flex flex-wrap items-center justify-between gap-2 p-4 hover:bg-surface-2"
                >
                  <span className="data">{o.orderNo}</span>
                  <span className="text-sm text-muted">
                    {
                      {
                        pending: "待付款",
                        paid: "已付款",
                        completed: "已完成",
                        closed: "已关闭",
                        reconciling: "待核实",
                      }[o.status]
                    }
                  </span>
                  <span className="data">{formatMoney(o.totalCents)}</span>
                </Link>
              ))
            ) : (
              <p className="p-5 text-muted">暂无订单。</p>
            )}
          </div>
          <nav className="counter-nav">
            {page > 1 && <Link href={`/account?page=${page - 1}`}>上一页</Link>}
            {orders.length > 20 && <Link href={`/account?page=${page + 1}`}>下一页</Link>}
          </nav>
        </section>
        <aside className="counter-stub">
          <h2 className="counter-heading">认领游客订单</h2>
          <p className="my-3 text-sm text-muted">可认领下单邮箱与当前账户一致的订单。</p>
          <BuyerForm action={claimOrderAction} label="认领订单" secondary>
            <div>
              <Label htmlFor="claim-no">订单号</Label>
              <Input id="claim-no" name="orderNo" required className="data" />
            </div>
            <div>
              <Label htmlFor="claim-secret">查单密码</Label>
              <Input
                id="claim-secret"
                name="password"
                type="password"
                autoComplete="off"
                required
                maxLength={8}
                className="data"
              />
            </div>
          </BuyerForm>
        </aside>
      </div>
    </CounterPage>
  );
}
