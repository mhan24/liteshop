import { Button, EmptyState } from "@liteshop/shared";
import { createRootRoute, createRoute, createRouter, Link } from "@tanstack/react-router";
import { SearchX } from "lucide-react";
import { AdminRoot } from "./components/shell";
import { AccountPage } from "./pages/account";
import { DashboardPage } from "./pages/dashboard";
import { InventoryPage } from "./pages/inventory";
import { OrderDetailPage, OrdersPage, parseOrdersSearch } from "./pages/orders";
import { ProductDetailPage, ProductsPage } from "./pages/products";
import { SettingsPage } from "./pages/settings";
import { parseWorkbenchSearch, WorkbenchPage } from "./pages/workbench";

function NotFound() {
  return (
    <EmptyState icon={<SearchX />} title="页面不存在" description="链接可能已失效，或对应的记录已被删除。" className="py-24"
      action={<Button asChild><Link to="/">返回概览</Link></Button>} />
  );
}

// 登录态由 AdminRoot 统一把关：未登录时任何地址都显示登录页，登录后留在原地址。
const rootRoute = createRootRoute({ component: AdminRoot, notFoundComponent: NotFound });
const at = <TPath extends string>(path: TPath) => ({ getParentRoute: () => rootRoute, path });

const dashboardRoute = createRoute({ ...at("/"), component: DashboardPage });
const ordersRoute = createRoute({ ...at("/orders"), validateSearch: parseOrdersSearch, component: OrdersPage });
const orderRoute = createRoute({
  ...at("/orders/$orderNo"),
  component: function Order() {
    const { orderNo } = orderRoute.useParams();
    return <OrderDetailPage key={orderNo} orderNo={orderNo} />;
  },
});
const workbenchRoute = createRoute({ ...at("/workbench"), validateSearch: parseWorkbenchSearch, component: WorkbenchPage });
const productsRoute = createRoute({ ...at("/products"), component: ProductsPage });
const productRoute = createRoute({
  ...at("/products/$id"),
  component: function Product() {
    const id = Number(productRoute.useParams().id);
    return Number.isInteger(id) && id > 0 ? <ProductDetailPage key={id} id={id} /> : <NotFound />;
  },
});
const inventoryRoute = createRoute({ ...at("/inventory"), component: InventoryPage });
const settingsRoute = createRoute({ ...at("/settings"), component: SettingsPage });
const accountRoute = createRoute({ ...at("/account"), component: AccountPage });

const routeTree = rootRoute.addChildren([
  dashboardRoute, ordersRoute, orderRoute, workbenchRoute, productsRoute, productRoute, inventoryRoute, settingsRoute, accountRoute,
]);

/** basepath 在运行时确定，同一份产物可挂在任意 ADMIN_PATH 下。 */
export function createAppRouter(basepath: string) {
  return createRouter({ routeTree, basepath, defaultPreload: false, scrollRestoration: true });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
