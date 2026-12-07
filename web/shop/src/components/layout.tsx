import { BrandMark, Button, EmptyState, Notice, ThemeToggle } from "@liteshop/shared";
import { Link, Outlet } from "@tanstack/react-router";
import { FileSearch, Megaphone, ShoppingCart, SearchX, User } from "lucide-react";
import { useEffect } from "react";
import { useSession, useSite } from "../lib/api";
import { useCart } from "../lib/cart";

export function RootLayout() {
  const { data: site } = useSite();
  const { data: session } = useSession();
  const count = useCart().reduce((sum, line) => sum + line.quantity, 0);
  const siteName = site?.siteName || "LiteShop";

  useEffect(() => {
    document.title = siteName;
  }, [siteName]);

  return (
    <div className="stripe-canvas flex min-h-screen flex-col">
      <div className="stripe-mesh-bar h-0.5" />
      <header className="sticky top-0 z-30 border-b border-border/70 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <Link to="/" className="flex min-w-0 items-center gap-2.5 text-foreground no-underline">
            <BrandMark className="h-7 w-7 shrink-0 text-primary" />
            <span className="truncate text-sm font-bold tracking-tight">{siteName}</span>
          </Link>
          <nav className="flex shrink-0 items-center gap-1">
            <Button asChild variant="ghost" size="sm">
              <Link to="/orders/query">
                <FileSearch className="h-4 w-4" />
                <span className="hidden sm:inline">查询订单</span>
              </Link>
            </Button>
            <Button asChild variant="ghost" size="sm">
              <Link to="/account">
                <User className="h-4 w-4" />
                <span className="hidden max-w-36 truncate sm:inline">{session?.authenticated ? session.email : "登录"}</span>
              </Link>
            </Button>
            <Button asChild variant="ghost" size="sm" className="relative">
              <Link to="/cart" aria-label={`购物车，${count} 件商品`}>
                <ShoppingCart className="h-4 w-4" />
                <span className="hidden sm:inline">购物车</span>
                {count > 0 && (
                  <span className="font-mono-num flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                    {count > 99 ? "99+" : count}
                  </span>
                )}
              </Link>
            </Button>
            <ThemeToggle className="h-8 w-8" />
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {site?.announcement && (
          <Notice tone="info" icon={<Megaphone className="mt-0.5 h-4 w-4 shrink-0" />} className="mb-6">
            <span className="whitespace-pre-wrap">{site.announcement}</span>
          </Notice>
        )}
        <Outlet />
      </main>

      <footer className="border-t border-border/70">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-5 text-xs text-muted-foreground sm:px-6">
          <span>© {new Date().getFullYear()} {siteName} · 价格以美元（USD）计</span>
          {site?.supportUrl && (
            <a href={site.supportUrl} target="_blank" rel="noopener noreferrer" className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
              联系客服
            </a>
          )}
        </div>
      </footer>
    </div>
  );
}

export function NotFoundPage() {
  return (
    <EmptyState
      icon={<SearchX />}
      title="页面不存在"
      description="链接可能已失效，或商品已经下架。"
      action={<Button asChild><Link to="/">返回首页</Link></Button>}
      className="py-24"
    />
  );
}
