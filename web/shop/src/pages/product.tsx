import { Badge, Button, cn, isApiError, Money, Notice, NumberStepper, Skeleton, errorMessage, toast } from "@liteshop/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, ShoppingCart, UserCheck, Zap } from "lucide-react";
import { useState } from "react";
import { NotFoundPage } from "../components/layout";
import { productQuery, type StoreSku } from "../lib/api";
import { cart, MAX_LINE_QUANTITY, useCart } from "../lib/cart";

export function ProductPage({ slug }: { slug: string }) {
  const navigate = useNavigate();
  const product = useQuery(productQuery(slug));
  const lines = useCart();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [quantity, setQuantity] = useState(1);

  if (product.isPending) {
    return (
      <div className="grid gap-8 md:grid-cols-2">
        <Skeleton className="aspect-[4/3] rounded-xl" />
        <div className="space-y-4">
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-24" />
          <Skeleton className="h-11" />
        </div>
      </div>
    );
  }
  if (product.isError) {
    if (isApiError(product.error, "NOT_FOUND")) return <NotFoundPage />;
    return (
      <Notice tone="danger" action={<Button size="sm" variant="outline" onClick={() => product.refetch()}>重试</Button>}>
        {errorMessage(product.error, "商品加载失败，请稍后再试")}
      </Notice>
    );
  }

  const p = product.data;
  const skus = p.skus ?? [];
  // 默认选中第一个有货的规格。
  const sku: StoreSku | undefined = skus.find((s) => s.id === selectedId) ?? skus.find((s) => s.stock > 0) ?? skus[0];
  const inCart = sku ? (lines.find((l) => l.skuId === sku.id)?.quantity ?? 0) : 0;
  const available = sku ? Math.max(0, Math.min(sku.stock, MAX_LINE_QUANTITY) - inCart) : 0;
  const qty = Math.min(quantity, Math.max(1, available));

  const add = (thenCheckout: boolean) => {
    if (!sku || available <= 0) return;
    if (!cart.add(sku.id, qty)) {
      toast.error("购物车已满，请先结算或移除部分商品");
      return;
    }
    setQuantity(1);
    if (thenCheckout) {
      void navigate({ to: "/checkout" });
    } else {
      toast.success("已加入购物车");
    }
  };

  return (
    <div className="animate-fade-up space-y-6">
      <nav aria-label="面包屑" className="flex items-center gap-1 text-xs text-muted-foreground">
        <Link to="/" className="text-muted-foreground no-underline hover:text-foreground">全部商品</Link>
        {p.categorySlug && (
          <>
            <ChevronRight className="h-3 w-3" />
            <Link to="/category/$slug" params={{ slug: p.categorySlug }} className="text-muted-foreground no-underline hover:text-foreground">
              {p.categoryName}
            </Link>
          </>
        )}
        <ChevronRight className="h-3 w-3" />
        <span className="truncate text-foreground">{p.name}</span>
      </nav>

      <div className="grid gap-8 md:grid-cols-2">
        <div className="stripe-card aspect-[4/3] overflow-hidden rounded-xl border border-border bg-muted">
          {p.imageUrl ? (
            <img src={p.imageUrl} alt={p.name} referrerPolicy="no-referrer" className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-linear-to-br from-primary/15 via-sky-400/10 to-teal-300/15 text-6xl font-bold text-primary/60">
              {p.name.slice(0, 1)}
            </div>
          )}
        </div>

        <div className="space-y-5">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">{p.name}</h1>
            {sku && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <Money cents={sku.priceCents} className="text-3xl font-bold" />
                {sku.fulfillment === "auto" ? (
                  <Badge variant="success"><Zap className="h-3 w-3" />付款后自动发货</Badge>
                ) : (
                  <Badge variant="info"><UserCheck className="h-3 w-3" />人工处理</Badge>
                )}
              </div>
            )}
          </div>

          {skus.length === 0 ? (
            <Notice>该商品暂无可购买的规格。</Notice>
          ) : (
            <>
              <fieldset className="space-y-2">
                <legend className="text-xs font-medium text-muted-foreground">规格</legend>
                <div className="flex flex-wrap gap-2">
                  {skus.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      aria-pressed={s.id === sku?.id}
                      onClick={() => { setSelectedId(s.id); setQuantity(1); }}
                      className={cn(
                        "cursor-pointer rounded-lg border px-3.5 py-2 text-left text-sm transition-colors focus-visible:ring-3 focus-visible:ring-primary/25 focus-visible:outline-none",
                        s.id === sku?.id ? "border-primary bg-primary/8 text-foreground ring-1 ring-primary" : "border-border bg-card text-foreground hover:border-slate-300 dark:hover:border-white/20",
                        s.stock <= 0 && "text-muted-foreground",
                      )}
                    >
                      <span className="font-medium">{s.name}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{s.stock > 0 ? <Money cents={s.priceCents} /> : "售罄"}</span>
                    </button>
                  ))}
                </div>
              </fieldset>

              {sku && (
                <div className="flex flex-wrap items-center gap-4">
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-muted-foreground">数量</p>
                    <NumberStepper value={qty} onChange={setQuantity} min={1} max={Math.max(1, available)} disabled={available <= 0} />
                  </div>
                  <p className="self-end pb-2 text-xs text-muted-foreground">
                    {sku.stock <= 0 ? "暂时缺货" : `库存 ${sku.stock} 件`}
                    {inCart > 0 && `，购物车中已有 ${inCart} 件`}
                  </p>
                </div>
              )}

              {sku && sku.fulfillment === "manual" && (sku.inputFields?.length ?? 0) > 0 && (
                <Notice tone="info">结算时需要填写：{sku.inputFields!.join("、")}</Notice>
              )}

              <div className="flex flex-wrap gap-3">
                <Button size="lg" className="min-w-36 flex-1 sm:flex-none" disabled={available <= 0} onClick={() => add(true)}>
                  {sku && sku.stock <= 0 ? "已售罄" : "立即购买"}
                </Button>
                <Button size="lg" variant="outline" className="min-w-36 flex-1 sm:flex-none" disabled={available <= 0} onClick={() => add(false)}>
                  <ShoppingCart className="h-4 w-4" />
                  加入购物车
                </Button>
              </div>
            </>
          )}
        </div>
      </div>

      {p.description && (
        <section className="stripe-card rounded-xl border border-border bg-card p-5 sm:p-6">
          <h2 className="mb-3 text-sm font-semibold text-foreground">商品说明</h2>
          <p className="text-sm leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">{p.description}</p>
        </section>
      )}
    </div>
  );
}
