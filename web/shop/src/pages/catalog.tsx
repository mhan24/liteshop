import { Badge, Button, cn, EmptyState, Input, Money, Notice, Skeleton, errorMessage } from "@liteshop/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PackageSearch, Search, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { categoriesQuery, productsQuery, type StoreProduct } from "../lib/api";

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

const chipClass = (active: boolean) =>
  cn(
    "inline-flex h-8 shrink-0 items-center rounded-full border px-3.5 text-xs font-medium no-underline transition-colors",
    active
      ? "border-primary bg-primary text-primary-foreground"
      : "border-border bg-card text-muted-foreground hover:border-slate-300 hover:text-foreground dark:hover:border-white/20",
  );

export function CatalogPage({ categorySlug = "" }: { categorySlug?: string }) {
  const [keyword, setKeyword] = useState("");
  const query = useDebounced(keyword.trim(), 250);
  const categories = useQuery(categoriesQuery);
  const products = useQuery(productsQuery(categorySlug, query));
  const current = categories.data?.find((c) => c.slug === categorySlug);

  return (
    <div className="animate-fade-up space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight text-foreground">{current?.name ?? "全部商品"}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{current?.description || "付款后自动发货，卡密同时发送到下单邮箱。"}</p>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索商品"
            aria-label="搜索商品"
            maxLength={100}
            className="pl-9"
          />
        </div>
      </div>

      {(categories.data?.length ?? 0) > 0 && (
        <nav aria-label="商品分类" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
          <Link to="/" className={chipClass(!categorySlug)}>全部</Link>
          {categories.data!.map((c) => (
            <Link key={c.slug} to="/category/$slug" params={{ slug: c.slug }} className={chipClass(c.slug === categorySlug)}>
              {c.name}
            </Link>
          ))}
        </nav>
      )}

      {products.isError ? (
        <Notice tone="danger" action={<Button size="sm" variant="outline" onClick={() => products.refetch()}>重试</Button>}>
          {errorMessage(products.error, "商品加载失败，请稍后再试")}
        </Notice>
      ) : products.isPending ? (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-56 rounded-xl" />)}
        </div>
      ) : products.data.length === 0 ? (
        <EmptyState
          icon={<PackageSearch />}
          title={query ? "没有找到相关商品" : "暂无在售商品"}
          description={query ? "换个关键词试试。" : "店主还没有上架商品，请稍后再来。"}
          className="py-20"
        />
      ) : (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {products.data.map((p) => <ProductCard key={p.id} product={p} />)}
        </div>
      )}
    </div>
  );
}

function ProductCard({ product }: { product: StoreProduct }) {
  const skus = product.skus ?? [];
  const minPrice = skus.length ? Math.min(...skus.map((s) => s.priceCents)) : 0;
  const inStock = skus.some((s) => s.stock > 0);
  const hasAuto = skus.some((s) => s.fulfillment === "auto");

  return (
    <Link
      to="/products/$slug"
      params={{ slug: product.slug }}
      className="stripe-card group flex flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground no-underline transition-all duration-150 hover:-translate-y-0.5 hover:border-primary/40"
    >
      <div className="relative aspect-[4/3] overflow-hidden bg-muted">
        {product.imageUrl ? (
          <img src={product.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-linear-to-br from-primary/15 via-sky-400/10 to-teal-300/15 text-3xl font-bold text-primary/60">
            {product.name.slice(0, 1)}
          </div>
        )}
        {!inStock && (
          <div className="absolute inset-0 flex items-center justify-center bg-background/70 backdrop-blur-[1px]">
            <Badge variant="secondary">已售罄</Badge>
          </div>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-2 p-3.5">
        <p className="line-clamp-2 text-sm leading-snug font-semibold">{product.name}</p>
        <div className="mt-auto flex items-end justify-between gap-2">
          <div className="flex items-baseline gap-1">
            <Money cents={minPrice} className="text-base font-bold" />
            {skus.length > 1 && <span className="text-[11px] text-muted-foreground">起</span>}
          </div>
          {hasAuto && inStock && (
            <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#0b7a5a] dark:text-[#4ef0d4]">
              <Zap className="h-3 w-3" />
              自动发货
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}
