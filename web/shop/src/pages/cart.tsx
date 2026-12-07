import { Button, Card, CardContent, EmptyState, Money, Notice, NumberStepper, Skeleton, errorMessage } from "@liteshop/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ShoppingCart, Trash2 } from "lucide-react";
import { quoteQuery, type QuoteSku } from "../lib/api";
import { cart, MAX_LINE_QUANTITY, useCart, type CartLine } from "../lib/cart";

export interface QuotedLine extends CartLine {
  /** 当前报价；规格已下架时为 undefined。 */
  sku?: QuoteSku;
}

/** 购物车与当前报价合并后的视图，购物车页与结账页共用。 */
export function useQuotedCart() {
  const lines = useCart();
  const quote = useQuery(quoteQuery(lines.map((l) => l.skuId)));
  const byId = new Map((quote.data ?? []).map((s) => [s.id, s]));
  const quoted: QuotedLine[] = lines.map((l) => ({ ...l, sku: byId.get(l.skuId) }));
  const ready = lines.length === 0 || quote.isSuccess;
  // 可以直接下单：每一行都在售且库存足够。
  const purchasable = ready && quoted.length > 0 && quoted.every((l) => l.sku && l.sku.stock >= l.quantity);
  const totalCents = quoted.reduce((sum, l) => sum + (l.sku ? l.sku.priceCents * l.quantity : 0), 0);
  return { lines: quoted, quote, ready, purchasable, totalCents };
}

/** 一行商品的不可购买原因；可购买时返回空串。 */
export function lineProblem(line: QuotedLine): string {
  if (!line.sku) return "已下架，请移除";
  if (line.sku.stock <= 0) return "已售罄，请移除";
  if (line.sku.stock < line.quantity) return `库存仅剩 ${line.sku.stock} 件，请减少数量`;
  return "";
}

export function CartPage() {
  const { lines, quote, ready, purchasable, totalCents } = useQuotedCart();

  if (lines.length === 0) {
    return (
      <EmptyState
        icon={<ShoppingCart />}
        title="购物车是空的"
        description="挑选商品后在这里统一结算。"
        action={<Button asChild><Link to="/">去逛逛</Link></Button>}
        className="py-24"
      />
    );
  }

  return (
    <div className="animate-fade-up space-y-6">
      <h1 className="text-2xl font-bold tracking-tight text-foreground">购物车</h1>
      {quote.isError && (
        <Notice tone="danger" action={<Button size="sm" variant="outline" onClick={() => quote.refetch()}>重试</Button>}>
          {errorMessage(quote.error, "价格与库存加载失败，请稍后再试")}
        </Notice>
      )}
      <div className="grid items-start gap-6 lg:grid-cols-[1fr_20rem]">
        <Card>
          <CardContent className="divide-y divide-border p-0">
            {!ready && !quote.isError
              ? lines.map((l) => <div key={l.skuId} className="p-4"><Skeleton className="h-14" /></div>)
              : lines.map((line) => <CartRow key={line.skuId} line={line} />)}
          </CardContent>
        </Card>

        <Card className="lg:sticky lg:top-20">
          <CardContent className="space-y-4 p-5">
            <div className="flex items-baseline justify-between">
              <span className="text-sm text-muted-foreground">合计</span>
              <Money cents={totalCents} className="text-2xl font-bold" />
            </div>
            {ready && !purchasable && <Notice>部分商品暂时无法购买，请按提示调整后再结算。</Notice>}
            {purchasable ? (
              <Button asChild size="lg" className="w-full"><Link to="/checkout">去结算</Link></Button>
            ) : (
              <Button size="lg" className="w-full" disabled>去结算</Button>
            )}
            <Button asChild variant="ghost" size="sm" className="w-full"><Link to="/">继续选购</Link></Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function CartRow({ line }: { line: QuotedLine }) {
  const { sku } = line;
  const problem = lineProblem(line);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4">
      <div className="min-w-0 flex-1 basis-48">
        {sku ? (
          <>
            <Link to="/products/$slug" params={{ slug: sku.productSlug }} className="text-sm font-semibold text-foreground no-underline hover:text-primary">
              {sku.productName}
            </Link>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {sku.skuName} · <Money cents={sku.priceCents} /> / 件
            </p>
          </>
        ) : (
          <p className="text-sm font-semibold text-muted-foreground">商品已下架</p>
        )}
        {problem && <p role="alert" className="mt-1 text-xs font-medium text-destructive">{problem}</p>}
      </div>
      {sku && sku.stock > 0 && (
        <NumberStepper
          value={line.quantity}
          onChange={(q) => cart.setQuantity(line.skuId, q)}
          min={1}
          max={Math.max(line.quantity, Math.min(sku.stock, MAX_LINE_QUANTITY))}
          aria-label={`${sku.productName} 数量`}
        />
      )}
      <div className="w-24 text-right">
        {sku && <Money cents={sku.priceCents * line.quantity} className="text-sm font-semibold" />}
      </div>
      <Button variant="ghost" size="icon-sm" aria-label="移除" onClick={() => cart.remove(line.skuId)}>
        <Trash2 className="h-4 w-4" />
      </Button>
    </div>
  );
}
