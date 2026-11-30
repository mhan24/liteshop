import Link from "next/link";
import type { ReactNode } from "react";
import "./counter.css";

export function CounterPage({ children }: { children: ReactNode }) {
  return <div className="counter-page">{children}</div>;
}

export function CounterHeader({
  title,
  href,
  back,
  children,
}: {
  title: string;
  href?: string;
  back?: string;
  children?: ReactNode;
}) {
  return (
    <header className="counter-header">
      {back && href && (
        <Link href={href} className="counter-back">
          <span aria-hidden>←</span> {back}
        </Link>
      )}
      <h1>{title}</h1>
      {children && <div className="counter-intro">{children}</div>}
    </header>
  );
}

export function EmptyCart({ recover = false }: { recover?: boolean }) {
  return (
    <div className="counter-empty">
      <div className="counter-empty-copy">
        <h2>购物车为空</h2>
        <p>选好商品规格后，加入购物车即可结算。</p>
        {recover && <Link className="underline" href="/checkout">取回上次订单回执</Link>}
      </div>
      <div className="counter-stub">
        <Link href="/" className="counter-primary">
          浏览商品 <span aria-hidden>→</span>
        </Link>
      </div>
    </div>
  );
}
