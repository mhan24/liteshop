import Link from "next/link";
import type { Metadata } from "next";
import { listCategories, listStoreProducts } from "@/server/catalog";
import { ProductCard } from "@/components/shop/product-card";
import { TicketArt } from "@/components/shop/ticket-art";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "数字商品商店",
  description: "选购数字卡密与人工服务，查询订单和交付进度。",
  alternates: { canonical: "/" },
};

const STEPS = [
  {
    title: "选商品",
    body: "选择商品规格和数量加入购物车，价格与库存实时更新。",
  },
  {
    title: "付款",
    body: "确认下单邮箱与应付金额，在订单有效期内前往 LitePay 收银台付款。",
  },
  {
    title: "查交付",
    body: "会员在账户中查看交付进度。游客请保存订单号和查单密码，凭下单邮箱查询。",
  },
] as const;

const FAQ = [
  {
    q: "付款后多久交付？",
    a: "自动发卡规格在收款确认后发放，人工服务由商家处理。如果收银台已显示支付成功、订单页仍为待支付，请稍等几秒刷新；超过 10 分钟仍未更新，请先在「订单查询」确认，或联系客服核对。",
  },
  {
    q: "在哪里查看交付内容？",
    a: "会员登录后可在「我的订单」查看。游客打开「订单查询」，填写订单号、下单邮箱和查单密码。",
  },
  {
    q: "查单密码忘了怎么办？",
    a: "会员下单或已认领的订单可在账户中查看。游客订单请联系商家，提供订单号和付款记录以便核对。",
  },
  {
    q: "用什么付款？",
    a: "通过 LitePay 收银台付款，支持币安、OKX 站内转账的 USDT 与 USDC，订单以美元（USD）计价。",
  },
  {
    q: "可以退款吗？",
    a: "请打开订单详情，在对应商品下提交售后申请。商家会在申请中回复，并记录补发或退款处理结果。",
  },
  {
    q: "订单关闭了怎么办？",
    a: "已关闭订单的库存会释放。如仍需购买，请重新下单。",
  },
] as const;

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; category?: string | string[] }>;
}) {
  const params = await searchParams;
  const q = Array.isArray(params.q) ? params.q[0] : params.q;
  const category = Array.isArray(params.category) ? params.category[0] : params.category;
  const [items, cats] = await Promise.all([
    listStoreProducts({ q, categorySlug: category }),
    listCategories(),
  ]);
  const activeCat = category ?? "";

  function catalogLink(slug?: string) {
    const next = new URLSearchParams();
    if (q) next.set("q", q);
    if (slug) next.set("category", slug);
    return next.size ? `/?${next}#catalog` : "/#catalog";
  }
  const filtered = Boolean(q || category);

  return (
    <div className="storefront">
      {!filtered && (
        <section className="counter-hero" aria-labelledby="store-title">
          <div className="hero-copy">
            <h1 id="store-title">
              数字卡密
              <br />
              <span>与服务</span>
            </h1>
            <p>选购数字卡密和人工服务。付款后，可在订单中查看卡密或跟进交付进度。</p>
            <a href="#catalog" className="counter-action">
              浏览商品 <span aria-hidden="true">↓</span>
            </a>
          </div>
          <TicketArt />
        </section>
      )}

      <section id="catalog" className="catalog-section" aria-labelledby="catalog-title">
        <header className="catalog-heading">
          <div className="catalog-title">
            {filtered ? <h1 id="catalog-title">商品目录</h1> : <h2 id="catalog-title">商品目录</h2>}
            <span className="catalog-count">
              <span className="data">{items.length}</span> 件
            </span>
          </div>
          <form action="/#catalog" role="search" className="catalog-search">
            <input
              type="search"
              name="q"
              defaultValue={q ?? ""}
              placeholder="商品名称、规格或编码"
              aria-label="搜索商品"
            />
            {category ? <input type="hidden" name="category" value={category} /> : null}
            <button type="submit">
              搜索 <span aria-hidden="true">↗</span>
            </button>
          </form>
        </header>

        {cats.length > 0 && (
          <nav className="catalog-filters" aria-label="商品分类">
            <Link href={catalogLink()} className="chip" aria-current={!activeCat ? "true" : undefined}>
              全部
            </Link>
            {cats.map((c) => (
              <Link
                key={c.id}
                href={catalogLink(c.slug)}
                className="chip"
                aria-current={activeCat === c.slug ? "true" : undefined}
              >
                {c.name}
              </Link>
            ))}
          </nav>
        )}

        {items.length ? (
          <ul className="catalog-grid">
            {items.map((product) => (
              <li key={product.slug}>
                <ProductCard product={product} />
              </li>
            ))}
          </ul>
        ) : (
          <div className="catalog-empty" role="status">
            <span className="empty-ticket" aria-hidden="true" />
            <div>
              <h3>{filtered ? "没有匹配的商品" : "暂无上架商品"}</h3>
              <p>
                {filtered
                  ? "可以换个关键词，或重新浏览全部商品。"
                  : "商品上架后会在这里显示。已有订单仍可查询。"}
              </p>
            </div>
            <Link href={filtered ? "/#catalog" : "/orders/query"}>
              {filtered ? "清除筛选" : "查询订单"} <span aria-hidden="true">→</span>
            </Link>
          </div>
        )}
      </section>

      <div className="shop-guidance">
        <section aria-labelledby="steps-heading">
          <h2 id="steps-heading">购买流程</h2>
          <ol className="purchase-steps">
            {STEPS.map((step) => (
              <li key={step.title}>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>
        <section id="faq" aria-labelledby="faq-heading">
          <h2 id="faq-heading">购买须知</h2>
          {FAQ.map((item) => (
            <details key={item.q} className="faq-item">
              <summary>{item.q}</summary>
              <p className="faq-answer">{item.a}</p>
            </details>
          ))}
        </section>
      </div>
    </div>
  );
}
