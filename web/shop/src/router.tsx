import { createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { NotFoundPage, RootLayout } from "./components/layout";
import { AccountPage } from "./pages/account";
import { CartPage } from "./pages/cart";
import { CatalogPage } from "./pages/catalog";
import { CheckoutPage } from "./pages/checkout";
import { OrderPage, OrderQueryPage } from "./pages/order";
import { MockPayPage, PayPage } from "./pages/pay";
import { ProductPage } from "./pages/product";

const rootRoute = createRootRoute({ component: RootLayout, notFoundComponent: NotFoundPage });
const at = <TPath extends string>(path: TPath) => ({ getParentRoute: () => rootRoute, path });

const indexRoute = createRoute({ ...at("/"), component: () => <CatalogPage /> });

const categoryRoute = createRoute({
  ...at("/category/$slug"),
  component: function Category() {
    const { slug } = categoryRoute.useParams();
    // key：切换分类时重置搜索框。
    return <CatalogPage key={slug} categorySlug={slug} />;
  },
});

const productRoute = createRoute({
  ...at("/products/$slug"),
  component: function Product() {
    const { slug } = productRoute.useParams();
    return <ProductPage key={slug} slug={slug} />;
  },
});

const cartRoute = createRoute({ ...at("/cart"), component: CartPage });
const checkoutRoute = createRoute({ ...at("/checkout"), component: CheckoutPage });

// 模拟收银台的地址由后端 mock 驱动生成：/pay/mock?order_no=…&ref=…
const mockPayRoute = createRoute({
  ...at("/pay/mock"),
  validateSearch: (search: Record<string, unknown>) => ({ order_no: typeof search.order_no === "string" ? search.order_no : "" }),
  component: function MockPay() {
    const { order_no } = mockPayRoute.useSearch();
    return <MockPayPage orderNo={order_no} />;
  },
});

const payRoute = createRoute({
  ...at("/pay/$orderNo"),
  component: function Pay() {
    const { orderNo } = payRoute.useParams();
    return <PayPage key={orderNo} orderNo={orderNo} />;
  },
});

const orderQueryRoute = createRoute({ ...at("/orders/query"), component: OrderQueryPage });

const orderRoute = createRoute({
  ...at("/orders/$orderNo"),
  component: function OrderDetail() {
    const { orderNo } = orderRoute.useParams();
    return <OrderPage key={orderNo} orderNo={orderNo} />;
  },
});

const accountRoute = createRoute({ ...at("/account"), component: AccountPage });

// 旧版会员订单地址，保持可用。
const accountOrderRoute = createRoute({
  ...at("/account/orders/$orderNo"),
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/orders/$orderNo", params: { orderNo: params.orderNo }, replace: true });
  },
});

const routeTree = rootRoute.addChildren([
  indexRoute, categoryRoute, productRoute, cartRoute, checkoutRoute, mockPayRoute, payRoute,
  orderQueryRoute, orderRoute, accountRoute, accountOrderRoute,
]);

export const router = createRouter({ routeTree, defaultPreload: "intent", scrollRestoration: true });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
