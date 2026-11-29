import Link from "next/link";
import type { Metadata } from "next";
import { listCategories, listStoreProducts } from "@/server/catalog";
import { ProductCard } from "@/components/shop/product-card";
import { Reveal } from "@/components/shop/reveal";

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

  const inStockCount = items.filter((p) => p.inStock).length;

  return (
    <div className="space-y-14 sm:space-y-20">
      <section className="relative -mx-4 -mt-12 overflow-hidden px-4 pt-14 pb-4 sm:-mx-6 sm:-mt-16 sm:px-6 sm:pt-20">
        <div aria-hidden className="hero-backdrop pointer-events-none absolute inset-0" />
        <div className="relative max-w-2xl">
          <p className="eyebrow inline-flex items-center gap-2">
            <span className="live-dot text-accent" />
            数字商品
          </p>
          <h1 className="mt-5 text-[32px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[40px]">
            选购卡密与数字服务
          </h1>
          <p className="mt-5 max-w-xl text-[15px] leading-7 text-muted">
            选择商品规格，查看单价、库存和交付方式。游客可直接购买，会员登录后可在账户中跟踪订单。
          </p>

          <form action="/" className="mt-8 flex max-w-md gap-2" role="search">
            <input
              name="q"
              defaultValue={q ?? ""}
              placeholder="搜索商品、规格或编码"
              aria-label="搜索商品"
              className="h-11 flex-1 rounded-sm border border-line-strong bg-surface-2 px-3.5 text-sm outline-none transition-[border-color,box-shadow] placeholder:text-faint focus:border-accent focus:ring-[3px] focus:ring-accent/20"
            />
            {category ? <input type="hidden" name="category" value={category} /> : null}
            <button
              type="submit"
              className="h-11 rounded-sm bg-accent px-5 text-sm font-medium text-accent-fg transition-colors hover:bg-accent-hover active:scale-[0.98]"
            >
              搜索
            </button>
          </form>

          <dl className="mt-10 flex flex-wrap gap-x-8 gap-y-3 text-xs text-faint">
            {[
              ["在售", `${inStockCount}`],
              ["付款", "USDT / USDC"],
              ["交付", "自动 / 人工"],
            ].map(([k, v]) => (
              <div key={k} className="flex items-baseline gap-2">
                <dt>{k}</dt>
                <dd className="data text-[13px] text-fg">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className="space-y-6" aria-labelledby="products-heading">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5">
            <p className="eyebrow">{"// 商品"}</p>
            <h2 id="products-heading" className="text-lg font-semibold tracking-[-0.01em]">
              全部商品
            </h2>
          </div>
          <p className="data text-xs text-faint">{items.length} 件</p>
        </div>

        {cats.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            <Link href="/" className="chip" data-active={activeCat === ""}>
              全部
            </Link>
            {cats.map((c) => (
              <Link
                key={c.id}
                href={`/?category=${c.slug}`}
                className="chip"
                data-active={activeCat === c.slug}
              >
                {c.name}
              </Link>
            ))}
          </div>
        ) : null}

        {items.length === 0 ? (
          <div className="space-y-2 rounded-md border border-dashed border-line-strong px-6 py-16 text-center">
            <p className="text-base font-medium">没有找到相关商品</p>
            <p className="text-sm text-muted">请尝试更换关键词，或清除分类筛选。</p>
            {q || category ? (
              <p className="pt-3">
                <Link href="/" className="text-sm text-accent underline-offset-4 hover:underline">
                  清除筛选条件
                </Link>
              </p>
            ) : null}
          </div>
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((p, i) => (
              <li key={p.slug}>
                <Reveal index={i % 6} className="h-full">
                  <ProductCard product={p} />
                </Reveal>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-6" aria-labelledby="steps-heading">
        <div className="space-y-1.5">
          <p className="eyebrow">{"// 流程"}</p>
          <h2 id="steps-heading" className="text-lg font-semibold tracking-[-0.01em]">
            购买流程
          </h2>
        </div>
        <ol className="grid gap-px overflow-hidden rounded-md border border-line bg-line sm:grid-cols-3">
          {STEPS.map((s, i) => (
            <li key={s.title} className="space-y-3 bg-surface p-6 sm:p-7">
              <span className="data text-xs text-accent">{String(i + 1).padStart(2, "0")}</span>
              <h3 className="text-[15px] font-semibold">{s.title}</h3>
              <p className="text-sm leading-6 text-muted">{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="grid gap-6 lg:grid-cols-[16rem_1fr] lg:gap-12" id="faq" aria-labelledby="faq-heading">
        <div className="space-y-1.5">
          <p className="eyebrow">{"// 常见问题"}</p>
          <h2 id="faq-heading" className="text-lg font-semibold tracking-[-0.01em]">
            购买前须知
          </h2>
        </div>
        <div className="divide-y divide-line border-y border-line">
          {FAQ.map((item) => (
            <details key={item.q} className="faq-item">
              <summary>{item.q}</summary>
              <div className="faq-answer">{item.a}</div>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
