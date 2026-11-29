import type { Metadata } from "next";
import { jsonForScriptTag } from "@/lib/security-headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getProductBySlug } from "@/server/catalog";
import { getSiteUrl } from "@/server/settings";
import { AddToCart } from "@/components/shop/add-to-cart";

export const revalidate = 60;

export async function generateStaticParams() {
  // 增量静态生成：首请求时渲染并缓存，商品变更由后台 revalidatePath 失效
  return [];
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const product = await getProductBySlug(slug);
  if (!product) return { title: "商品不存在" };
  const description = product.seoDescription || product.description.slice(0, 150) || product.name;
  return {
    title: product.name,
    description,
    alternates: { canonical: `/products/${product.slug}` },
    openGraph: {
      title: product.name,
      description,
      type: "website",
      images: product.imageUrl ? [product.imageUrl] : undefined,
    },
  };
}

export default async function ProductPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const [product, siteUrl] = await Promise.all([getProductBySlug(slug), getSiteUrl()]);
  if (!product) notFound();

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    description: product.description || undefined,
    image: product.imageUrl || undefined,
    offers: product.skus.map((sku) => ({
      sku: sku.code,
      "@type": "Offer",
      url: `${siteUrl}/products/${product.slug}`,
      priceCurrency: "USD",
      price: (sku.priceCents / 100).toFixed(2),
      availability: sku.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
    })),
  };

  return (
    <article className="space-y-14">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonForScriptTag(jsonLd) }} />

      <nav className="text-xs text-muted" aria-label="面包屑">
        <Link href="/" className="hover:text-fg">
          商品
        </Link>
        {product.categorySlug ? (
          <>
            <span className="px-1.5">/</span>
            <Link href={`/?category=${product.categorySlug}`} className="hover:text-fg">
              {product.categoryName}
            </Link>
          </>
        ) : null}
        <span className="px-1.5">/</span>
        <span className="text-fg">{product.name}</span>
      </nav>

      <div className="grid gap-12 lg:grid-cols-[1.25fr_1fr]">
        <section className="space-y-7">
          <header className="space-y-4">
            <h1 className="text-3xl font-semibold leading-[1.12] tracking-[-0.025em] sm:text-4xl">
              {product.name}
            </h1>
            <p className="eyebrow">
              {product.skus.length} 种规格 · {product.inStock ? "可订购" : "暂时缺货"}
            </p>
          </header>

          {product.imageUrl ? (
            <div className="overflow-hidden rounded-md border border-line bg-surface-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={product.imageUrl} alt={product.name} className="w-full object-cover" />
            </div>
          ) : null}

          {product.description ? (
            <div className="whitespace-pre-wrap text-sm leading-7 text-muted">{product.description}</div>
          ) : (
            <p className="text-sm leading-7 text-muted">该商品暂无详细介绍。</p>
          )}

          <section className="space-y-4 border-t border-line pt-7">
            <h2 className="text-lg font-semibold tracking-[-0.01em]">交付方式</h2>
            <ul className="space-y-2.5 text-sm leading-6 text-muted">
              <li>所选规格标明交付方式。自动发卡规格在收款确认后发放，人工服务由商家处理。</li>
              <li>会员可在账户中查看交付内容。游客凭订单号、下单邮箱和查单密码查询。</li>
              <li>如需商家协助，请在订单详情中为相应商品提交售后申请。</li>
            </ul>
          </section>
        </section>

        <aside className="lg:sticky lg:top-24 lg:self-start">
          <div className="space-y-6 rounded-md border border-line bg-surface p-7">
            <AddToCart slug={product.slug} name={product.name} skus={product.skus} />

            <div className="space-y-3 border-t border-line pt-5 text-xs leading-5 text-muted">
              <p>通过 LitePay 收银台支持 USDT / USDC 付款，订单以美元（USD）计价。</p>
              <p>游客请保存订单号和查单密码，以便查看交付和申请售后。</p>
            </div>
          </div>
        </aside>
      </div>
    </article>
  );
}
