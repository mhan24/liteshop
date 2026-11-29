import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getCategoryBySlug, listStoreProducts } from "@/server/catalog";
import { ProductCard } from "@/components/shop/product-card";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const category = await getCategoryBySlug(slug);
  if (!category) return { title: "分类不存在" };
  return {
    title: category.name,
    description: category.description || `${category.name} 分类下的数字商品`,
    alternates: { canonical: `/category/${category.slug}` },
  };
}

export default async function CategoryPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const category = await getCategoryBySlug(slug);
  if (!category) notFound();
  const items = await listStoreProducts({ categorySlug: slug });

  return (
    <div className="catalog-category">
      <Link href="/#catalog" className="catalog-back">
        ← 商品目录
      </Link>
      <header className="catalog-heading">
        <div>
          <div className="catalog-title">
            <h1>{category.name}</h1>
            <span className="catalog-count">
              <span className="data">{items.length}</span> 件
            </span>
          </div>
          {category.description && <p className="mt-3 max-w-xl text-muted">{category.description}</p>}
        </div>
      </header>
      {items.length ? (
        <ul className="catalog-grid">
          {items.map((p) => (
            <li key={p.slug}>
              <ProductCard product={p} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="catalog-empty">
          <span className="empty-ticket" aria-hidden="true" />
          <h2>该分类暂无商品</h2>
          <Link href="/#catalog">浏览全部商品 →</Link>
        </div>
      )}
    </div>
  );
}
