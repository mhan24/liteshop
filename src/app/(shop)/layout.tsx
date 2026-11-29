import Link from "next/link";
import "./storefront.css";
import { CartProvider } from "@/components/shop/cart";
import { ShopNav } from "@/components/shop/shop-nav";
import { BrandMark } from "@/components/ui/brand-mark";
import { ThemeSelect } from "@/components/ui/theme-select";
import { getSiteName, getSupportUrl } from "@/server/settings";

export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  // 构建期预渲染静态页（/cart 等）时数据库不可用 → 回落默认值
  let siteName = "liteshop";
  let supportUrl: string | null = null;
  try {
    [siteName, supportUrl] = await Promise.all([getSiteName(), getSupportUrl()]);
  } catch {
    /* build-time fallback */
  }

  return (
    <CartProvider>
      <div className="shop-shell">
        <a href="#shop-main" className="skip-link">
          跳至主要内容
        </a>
        <header className="shop-header">
          <div className="shop-width shop-masthead">
            <Link href="/" className="shop-brand">
              <BrandMark />
              <span>{siteName}</span>
            </Link>
            <ShopNav />
            <div className="shop-theme">
              <ThemeSelect />
            </div>
          </div>
        </header>
        <main id="shop-main" tabIndex={-1} className="shop-width shop-main">
          {children}
        </main>
        <footer className="shop-footer">
          <div className="shop-width">
            <span>
              © {new Date().getFullYear()} {siteName} · 数字商品商店
            </span>
            <nav aria-label="页脚导航">
              <Link href="/orders/query">订单查询</Link>
              {supportUrl ? (
                <a href={supportUrl} target="_blank" rel="noopener noreferrer">
                  联系客服
                </a>
              ) : null}
            </nav>
          </div>
        </footer>
      </div>
    </CartProvider>
  );
}
