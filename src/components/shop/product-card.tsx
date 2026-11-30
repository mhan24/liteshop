import Link from "next/link";
import { formatMoney } from "@/lib/money";
import type { ProductView } from "@/server/catalog";

export function ProductCard({ product }: { product: ProductView }) {
  const methods = new Set(product.skus.map((sku) => sku.fulfillmentType));
  const delivery = methods.size > 1 ? "自动 / 人工" : methods.has("manual") ? "人工交付" : "自动发卡";
  const variablePrice = product.skus.some((sku) => sku.priceCents !== product.priceCents);
  return (
    <Link href={`/products/${product.slug}`} className="catalog-card">
      <div className="catalog-card-main">
        {product.imageUrl && (
          /* 商品图接受店主配置的外部域名。 */
          // eslint-disable-next-line @next/next/no-img-element
          <img src={product.imageUrl} alt="" loading="lazy" width="88" height="88" />
        )}
        <div className="min-w-0">
          <span className="catalog-method">{delivery}</span>
          <h3>{product.name}</h3>
          {product.description && <p>{product.description}</p>}
        </div>
      </div>
      <div className="catalog-price">
        <span className="data">
          {formatMoney(product.priceCents)}
          {variablePrice ? <small> 起</small> : null}
        </span>
        <span className={product.stock > 0 ? "stock-on" : "text-faint"}>
          {product.stock > 0 ? (
            <>
              库存 <b className="data">{product.stock}</b>
            </>
          ) : (
            "缺货"
          )}
        </span>
      </div>
    </Link>
  );
}
