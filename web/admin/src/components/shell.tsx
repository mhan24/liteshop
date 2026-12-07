import { Badge, BrandMark, Button, Card, CardContent, cn, Field, Input, Notice, Separator, Skeleton, ThemeToggle, errorMessage, unwrap, useTheme } from "@liteshop/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { Activity, Boxes, ChevronsUpDown, ClipboardList, KeyRound, LogOut, Menu, Moon, Package, ReceiptText, Settings2, Sun, User, UserCog, X, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, setSession, useSession, type AdminSession } from "../lib/api";
import { dashboardQuery } from "../pages/dashboard";

interface NavItem {
  to: "/" | "/orders" | "/workbench" | "/products" | "/inventory" | "/settings" | "/account";
  label: string;
  icon: LucideIcon;
  ownerOnly?: boolean;
  /** 需要处理的事项数，显示为角标。 */
  count?: number;
}

/** 整个后台的入口：未登录显示登录页，已登录显示带导航的外壳。 */
export function AdminRoot() {
  const session = useSession();
  if (session.isPending) {
    return <div className="stripe-canvas flex min-h-screen items-center justify-center"><Skeleton className="h-64 w-full max-w-[420px] rounded-xl" /></div>;
  }
  if (session.isError) {
    return (
      <div className="stripe-canvas flex min-h-screen items-center justify-center px-4">
        <Notice tone="danger" className="w-full max-w-[420px]" action={<Button size="sm" variant="outline" onClick={() => session.refetch()}>重试</Button>}>
          {errorMessage(session.error, "无法连接到服务，请稍后再试")}
        </Notice>
      </div>
    );
  }
  return session.data ? <AdminShell session={session.data} /> : <LoginPage />;
}

function LoginPage() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: () => unwrap(api.POST("/api/admin/login", { body: { username: username.trim(), password } })),
    onSuccess: setSession,
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!login.isPending) login.mutate();
  };

  return (
    <div className="stripe-canvas relative flex min-h-screen flex-col items-center justify-center px-4 py-12">
      <div className="fixed top-4 right-4 z-20"><ThemeToggle className="h-8 w-8" /></div>
      <div className="animate-fade-up w-full max-w-[420px]">
        <div className="mb-7 text-center">
          <div className="mx-auto mb-3.5 inline-flex items-center justify-center">
            <BrandMark className="h-11 w-11 rounded-xl text-primary shadow-md shadow-primary/25" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">LiteShop 运营后台</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">登录以管理订单、商品、卡密与售后</p>
        </div>
        <Card>
          <CardContent className="p-6">
            <form onSubmit={onSubmit} className="space-y-4">
              <Field label="用户名" required>
                <Input required autoFocus autoComplete="username" maxLength={64} value={username} onChange={(e) => setUsername(e.target.value)} />
              </Field>
              <Field label="密码" required>
                <Input type="password" required autoComplete="current-password" maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              {login.isError && <Notice tone="danger">{errorMessage(login.error, "登录失败，请稍后再试")}</Notice>}
              <Button type="submit" size="lg" className="w-full" loading={login.isPending}>登录</Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function AdminShell({ session }: { session: AdminSession }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const { theme, toggle } = useTheme();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigating = useRouterState({ select: (s) => s.status === "pending" });
  // 角标数据跟随概览页的查询，每分钟刷新一次。
  const { data: dash } = useQuery({ ...dashboardQuery, refetchInterval: 60_000 });

  // 切换页面后收起移动端抽屉。
  useEffect(() => setDrawerOpen(false), [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const logout = useMutation({
    mutationFn: () => unwrap(api.POST("/api/admin/logout")),
    // 即使请求失败也清掉本地会话：Cookie 仍有效的话，下次刷新会恢复登录。
    onSettled: () => setSession(null),
  });

  const isOwner = session.role === "owner";
  const navItems: NavItem[] = [
    { to: "/", label: "经营概览", icon: Activity },
    { to: "/orders", label: "订单管理", icon: ReceiptText, count: dash ? dash.needsReview + dash.latePayments + dash.shortStock : 0 },
    { to: "/workbench", label: "待办工作台", icon: ClipboardList, count: dash ? dash.manualPending + dash.openCases : 0 },
    { to: "/products", label: "商品管理", icon: Package },
    { to: "/inventory", label: "卡密库存", icon: Boxes },
    { to: "/settings", label: "系统设置", icon: Settings2, ownerOnly: true },
  ];

  const sidebar = (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-4 pt-5 pb-4">
        <Link to="/" className="group flex items-center gap-2.5 text-foreground no-underline">
          <BrandMark className="h-7 w-7 text-primary transition-transform duration-150 group-hover:scale-105" />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-bold tracking-tight">LiteShop</span>
              <Badge variant="default" className="px-1.5 py-0 text-[10px] font-semibold">{isOwner ? "店主" : "操作员"}</Badge>
            </div>
            <p className="text-[11px] text-muted-foreground">运营后台</p>
          </div>
        </Link>
        <Button variant="ghost" size="icon-sm" onClick={() => setDrawerOpen(false)} className="lg:hidden" aria-label="关闭菜单"><X className="h-4 w-4" /></Button>
      </div>
      <Separator />
      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4" aria-label="后台导航">
        <div className="px-2.5 pb-1.5 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">工作台</div>
        {navItems.filter((item) => !item.ownerOnly || isOwner).map(({ to, label, icon: Icon, count }) => {
          const active = to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`);
          return (
            <Link
              key={to}
              to={to}
              aria-current={active ? "page" : undefined}
              className={cn(
                "group relative flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium no-underline transition-colors",
                active ? "bg-accent font-semibold text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {active && <span className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-r-full bg-primary" />}
              <Icon className={cn("h-4 w-4 shrink-0", active ? "text-primary" : "text-muted-foreground group-hover:text-foreground")} />
              <span className="flex-1">{label}</span>
              {!!count && (
                <span className="font-mono-num flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-[#f5a623]/20 px-1.5 text-[10px] font-semibold text-[#9a5b00] dark:text-amber-300" aria-label={`${count} 项待处理`}>
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      <div ref={menuRef} className="relative border-t border-border p-3">
        {menuOpen && (
          <div className="animate-radix-content absolute right-3 bottom-16 left-3 z-50 rounded-xl border border-border bg-popover p-1.5 text-xs shadow-xl">
            <div className="px-2.5 py-1.5 font-semibold text-muted-foreground">{isOwner ? "店主" : "操作员"} · {session.username}</div>
            <Separator className="my-1" />
            <Link to="/account" onClick={() => setMenuOpen(false)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-foreground no-underline hover:bg-muted">
              <UserCog className="h-3.5 w-3.5" />
              <span>{isOwner ? "账号密码与操作员" : "账号与密码"}</span>
            </Link>
            <button type="button" onClick={() => { setMenuOpen(false); toggle(); }} className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-muted">
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              <span>{theme === "dark" ? "切换浅色主题" : "切换深色主题"}</span>
            </button>
            <Separator className="my-1" />
            <button type="button" disabled={logout.isPending} onClick={() => logout.mutate()} className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-destructive hover:bg-destructive/10 disabled:opacity-50">
              <LogOut className="h-3.5 w-3.5" />
              <span>退出登录</span>
            </button>
          </div>
        )}
        <button type="button" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)} className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-2 text-left transition hover:bg-muted">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/12 text-primary">{isOwner ? <KeyRound className="h-3.5 w-3.5" /> : <User className="h-3.5 w-3.5" />}</div>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-foreground">{session.username}</div>
              <div className="flex items-center gap-1 text-[10px] text-[#0b7a5a] dark:text-[#4ef0d4]"><span className="h-1.5 w-1.5 rounded-full bg-[#00b894]" /><span>会话已保护</span></div>
            </div>
          </div>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="stripe-canvas flex min-h-screen flex-col lg:flex-row">
      {navigating && <div className="fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden bg-primary/20"><div className="stripe-mesh-bar h-full w-1/2 animate-pulse" /></div>}
      <aside className="hidden border-r border-border bg-card/95 backdrop-blur-md lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-60 lg:shrink-0 lg:flex-col">{sidebar}</aside>
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border bg-card/95 px-4 backdrop-blur-md lg:hidden">
        <div className="flex items-center gap-2.5">
          <Button variant="outline" size="icon-sm" onClick={() => setDrawerOpen(true)} aria-label="打开菜单"><Menu className="h-4 w-4" /></Button>
          <Link to="/" className="flex items-center gap-2 text-foreground no-underline"><BrandMark className="h-6 w-6 text-primary" /><span className="text-sm font-bold tracking-tight">LiteShop</span></Link>
        </div>
        <div className="flex items-center gap-2">
          <ThemeToggle className="h-8 w-8" />
          <Button variant="outline" size="xs" onClick={() => logout.mutate()} loading={logout.isPending}>退出</Button>
        </div>
      </header>
      {drawerOpen && (
        <div className="fixed inset-0 z-40 flex bg-[#0a2540]/45 backdrop-blur-xs lg:hidden" onClick={(e) => { if (e.target === e.currentTarget) setDrawerOpen(false); }}>
          <div className="w-64 max-w-[82vw] bg-card shadow-2xl">{sidebar}</div>
        </div>
      )}
      <main className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          <div className="mb-1 hidden justify-end lg:flex"><ThemeToggle className="h-8 w-8" /></div>
          <div className="animate-fade-up"><Outlet /></div>
        </div>
      </main>
    </div>
  );
}
