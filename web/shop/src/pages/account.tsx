import {
  Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Field, Input, Money, Notice, OrderStatusBadge, OrderTime, Pagination, Skeleton,
  Tabs, TabsContent, TabsList, TabsTrigger, isApiError, errorMessage, toast, unwrap,
} from "@liteshop/shared";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { LogOut, ReceiptText } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Turnstile } from "../components/turnstile";
import { api, setSession, useSession, useSite } from "../lib/api";

const PAGE_SIZE = 10;

export function AccountPage() {
  const { data: session, isPending } = useSession();
  if (isPending) return <Skeleton className="mx-auto h-80 max-w-md rounded-xl" />;
  return session?.authenticated ? <Orders email={session.email ?? ""} /> : <AuthCard />;
}

// ---- 未登录：登录 / 注册 / 找回密码 ----

function AuthCard() {
  const { data: site } = useSite();
  const [tab, setTab] = useState("login");
  const emailReady = site?.emailReady !== false;

  return (
    <Card className="animate-fade-up mx-auto max-w-md">
      <CardHeader>
        <CardTitle>会员账号</CardTitle>
        <p className="text-xs text-muted-foreground">登录后可以集中查看订单，无需保存查单密码。不注册也可以直接购买。</p>
      </CardHeader>
      <CardContent>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="w-full">
            <TabsTrigger value="login" className="flex-1">登录</TabsTrigger>
            <TabsTrigger value="register" className="flex-1">注册</TabsTrigger>
            <TabsTrigger value="reset" className="flex-1">找回密码</TabsTrigger>
          </TabsList>
          <TabsContent value="login" className="pt-4"><LoginForm /></TabsContent>
          <TabsContent value="register" className="pt-4">
            {emailReady ? <CodeForm purpose="register" /> : <Notice>店铺暂未开通邮件服务，无法注册。你仍然可以以游客身份购买。</Notice>}
          </TabsContent>
          <TabsContent value="reset" className="pt-4">
            {emailReady ? <CodeForm purpose="reset" onDone={() => setTab("login")} /> : <Notice>店铺暂未开通邮件服务，无法找回密码，请联系客服。</Notice>}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}

/** 登录状态变化后，按身份缓存的订单数据全部作废。 */
function useResetOrderCaches() {
  const queryClient = useQueryClient();
  return () => {
    queryClient.removeQueries({ queryKey: ["account-orders"] });
    void queryClient.invalidateQueries({ queryKey: ["order"] });
  };
}

function LoginForm() {
  const resetCaches = useResetOrderCaches();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: () => unwrap(api.POST("/api/shop/auth/login", { body: { email: email.trim(), password } })),
    onSuccess: (session) => {
      setSession(session);
      resetCaches();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!login.isPending) login.mutate();
  };
  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <Field label="邮箱" required>
        <Input type="email" required autoComplete="username" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      <Field label="密码" required>
        <Input type="password" required autoComplete="current-password" maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      {login.isError && <Notice tone="danger">{errorMessage(login.error, "登录失败，请稍后再试")}</Notice>}
      <Button type="submit" size="lg" className="w-full" loading={login.isPending}>登录</Button>
    </form>
  );
}

/** 剩余冷却秒数；0 表示可以再次发送。 */
function useCooldown(): [number, (seconds: number) => void] {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [until]);
  return [Math.max(0, Math.ceil((until - now) / 1000)), (seconds) => { setNow(Date.now()); setUntil(Date.now() + seconds * 1000); }];
}

/** 注册与找回密码流程相同：邮箱验证码 + 新密码。 */
function CodeForm({ purpose, onDone }: { purpose: "register" | "reset"; onDone?: () => void }) {
  const { data: site } = useSite();
  const resetCaches = useResetOrderCaches();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [humanToken, setHumanToken] = useState("");
  const [round, setRound] = useState(0);
  const [cooldown, startCooldown] = useCooldown();
  const needsHuman = Boolean(site?.turnstileSiteKey);

  const sendCode = useMutation({
    mutationFn: () =>
      unwrap(api.POST("/api/shop/auth/code", { body: { purpose, email: email.trim(), ...(humanToken ? { humanToken } : {}) } })),
    onSuccess: () => {
      startCooldown(60);
      // 不透露邮箱是否已注册：两种情况提示相同。
      toast.success("如果该邮箱符合条件，验证码已发送，请在 15 分钟内使用");
    },
    onError: (error) => {
      if (isApiError(error, "RATE_LIMITED") && error.retryAfterSeconds > 0) startCooldown(error.retryAfterSeconds);
      toast.error(errorMessage(error, "验证码发送失败，请稍后再试"));
    },
    onSettled: () => {
      setHumanToken("");
      setRound((n) => n + 1);
    },
  });

  const submit = useMutation({
    mutationFn: async () => {
      const body = { email: email.trim(), code: code.trim(), password };
      if (purpose === "register") {
        setSession(await unwrap(api.POST("/api/shop/auth/register", { body })));
      } else {
        await unwrap(api.POST("/api/shop/auth/reset", { body }));
      }
    },
    onSuccess: () => {
      if (purpose === "register") {
        resetCaches();
        toast.success("注册成功");
      } else {
        toast.success("密码已重置，请用新密码登录");
        onDone?.();
      }
    },
  });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!submit.isPending) submit.mutate();
  };
  const canSend = email.trim() !== "" && cooldown === 0 && (!needsHuman || humanToken !== "");

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <Field label="邮箱" required>
        <Input type="email" required autoComplete="username" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      {needsHuman && <Turnstile siteKey={site!.turnstileSiteKey!} onToken={setHumanToken} resetKey={round} />}
      <Field label="邮箱验证码" required>
        <div className="flex gap-2">
          <Input
            required
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            placeholder="6 位数字"
            className="font-mono-num"
          />
          <Button type="button" variant="outline" className="shrink-0" disabled={!canSend} loading={sendCode.isPending} onClick={() => sendCode.mutate()}>
            {cooldown > 0 ? `${cooldown} 秒后重发` : "发送验证码"}
          </Button>
        </div>
      </Field>
      <Field label={purpose === "register" ? "设置密码" : "新密码"} required hint="至少 8 位。">
        <Input type="password" required minLength={8} maxLength={128} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      {submit.isError && <Notice tone="danger">{errorMessage(submit.error, "操作失败，请稍后再试")}</Notice>}
      <Button type="submit" size="lg" className="w-full" loading={submit.isPending}>{purpose === "register" ? "注册" : "重置密码"}</Button>
    </form>
  );
}

// ---- 已登录：我的订单 ----

function Orders({ email }: { email: string }) {
  const resetCaches = useResetOrderCaches();
  const [page, setPage] = useState(1);
  const orders = useQuery({
    queryKey: ["account-orders", page] as const,
    queryFn: () => unwrap(api.GET("/api/shop/account/orders", { params: { query: { page, pageSize: PAGE_SIZE } } })),
    placeholderData: keepPreviousData,
  });
  const logout = useMutation({
    mutationFn: () => unwrap(api.POST("/api/shop/auth/logout")),
    onSuccess: () => {
      setSession({ authenticated: false });
      resetCaches();
    },
    onError: (error) => toast.error(errorMessage(error, "退出失败，请稍后再试")),
  });
  const items = orders.data?.items ?? [];

  return (
    <div className="animate-fade-up mx-auto max-w-3xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight text-foreground">我的订单</h1>
          <p className="mt-1 truncate text-sm text-muted-foreground">{email}</p>
        </div>
        <Button variant="outline" size="sm" loading={logout.isPending} onClick={() => logout.mutate()}>
          <LogOut className="h-4 w-4" />
          退出登录
        </Button>
      </div>

      {orders.isError ? (
        <Notice tone="danger" action={<Button size="sm" variant="outline" onClick={() => orders.refetch()}>重试</Button>}>
          {errorMessage(orders.error, "订单加载失败，请稍后再试")}
        </Notice>
      ) : orders.isPending ? (
        <Skeleton className="h-64 rounded-xl" />
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon={<ReceiptText />}
            title="还没有订单"
            description="登录状态下的订单会自动出现在这里；之前的游客订单可以在订单详情页归入账号。"
            action={<Button asChild><Link to="/">去逛逛</Link></Button>}
          />
        </Card>
      ) : (
        <>
          <Card>
            <CardContent className="divide-y divide-border p-0">
              {items.map((o) => (
                <Link
                  key={o.orderNo}
                  to="/orders/$orderNo"
                  params={{ orderNo: o.orderNo }}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-4 text-foreground no-underline transition-colors hover:bg-muted/50"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="truncate text-sm font-medium">{o.summary}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      <span className="font-mono-num">{o.orderNo}</span> · <OrderTime value={o.createdAt} />
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <OrderStatusBadge status={o.status} />
                    <Money cents={o.totalCents} className="w-20 text-right text-sm font-semibold" />
                  </div>
                </Link>
              ))}
            </CardContent>
          </Card>
          <Pagination page={page} pageSize={PAGE_SIZE} total={orders.data?.total ?? 0} onPageChange={setPage} disabled={orders.isFetching} />
        </>
      )}
    </div>
  );
}
