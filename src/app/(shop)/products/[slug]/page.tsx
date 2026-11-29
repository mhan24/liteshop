import type { Metadata } from "next";
import { jsonForScriptTag } from "@/lib/security-headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getProductBySlug } from "@/server/catalog";
import { getSiteUrl } from "@/server/settings";
import { CounterPage } from "@/components/shop/counter";
import { BrandMark } from "@/components/ui/brand-mark";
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
    <CounterPage>
      <article>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonForScriptTag(jsonLd) }} />
        <nav className="counter-back" aria-label="面包屑">
          <Link href="/">商品</Link>
          {product.categorySlug && (
            <>
              <span aria-hidden>/</span>
              <Link href={`/category/${product.categorySlug}`}>{product.categoryName}</Link>
            </>
          )}
          <span aria-hidden>/</span>
          <span aria-current="page">{product.name}</span>
        </nav>

        <div className="counter-ticket">
          <header className="counter-product-face">
            <div>
              <p className="data text-xs">{product.categoryName || "数字商品"}</p>
              <h1>{product.name}</h1>
              {product.description && <p className="whitespace-pre-wrap leading-7">{product.description}</p>}
            </div>
            {!product.imageUrl && (
              <div className="counter-emblem" aria-hidden="true">
                <BrandMark className="counter-emblem-mark" />
              </div>
            )}
            {product.imageUrl && (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img className="counter-product-photo" src={product.imageUrl} alt={product.name} />
            )}
            <div className="counter-product-meta">
              <span>
                <span className="data">{product.skus.length}</span> 种规格
              </span>
              <span className="data text-xs">{product.slug}</span>
            </div>
          </header>
          <aside className="counter-stub">
            <AddToCart slug={product.slug} name={product.name} skus={product.skus} />
          </aside>
        </div>

        <section className="counter-supplement">
          <h2 className="counter-heading">购买与交付</h2>
          <dl className="space-y-4 text-sm">
            <div>
              <dt className="font-semibold">付款</dt>
              <dd className="mt-1 text-muted">订单以美元计价，LitePay 收银台支持 USDT / USDC。</dd>
            </div>
            <div>
              <dt className="font-semibold">领取</dt>
              <dd className="mt-1 text-muted">
                自动发卡规格在收款确认后发放，人工服务由商家交付。会员在账户中查看，游客凭订单号、下单邮箱和查单密码查询。
              </dd>
            </div>
            <div>
              <dt className="font-semibold">售后</dt>
              <dd className="mt-1 text-muted">打开订单详情，选择对应商品即可提交申请。</dd>
            </div>
          </dl>
        </section>
      </article>
    </CounterPage>
  );
}
