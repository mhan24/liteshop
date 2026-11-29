"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CartLink } from "./cart-link";

export function ShopNav() {
  const path = usePathname();
  const browsing = path === "/" || path.startsWith("/category/") || path.startsWith("/products/");
  return (
    <nav aria-label="商城导航" className="shop-nav">
      <Link href="/" aria-current={browsing ? "location" : undefined}>
        商品目录
      </Link>
      <Link href="/orders/query" aria-current={path === "/orders/query" ? "page" : undefined}>
        订单查询
      </Link>
      <Link href="/account" aria-current={path.startsWith("/account") ? "location" : undefined}>
        账户
      </Link>
      <CartLink active={path === "/cart"} />
    </nav>
  );
}
