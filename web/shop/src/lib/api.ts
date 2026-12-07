import { createApi, unwrap, type Schemas } from "@liteshop/shared";
import { QueryClient, queryOptions, useQuery } from "@tanstack/react-query";

export type Site = Schemas["SiteDTO"];
export type Session = Schemas["BuyerSessionDTO"];
export type StoreProduct = Schemas["StoreProductDTO"];
export type StoreSku = Schemas["StoreSkuDTO"];
export type QuoteSku = Schemas["QuoteSkuDTO"];
export type Order = Schemas["OrderDTO"];
export type OrderItem = Schemas["OrderItemDTO"];
export type SupportCase = Schemas["CaseDTO"];

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 15_000, retry: 1, refetchOnWindowFocus: false } },
});

// CSRF 令牌只放在内存里：它由会话 Cookie 派生，刷新页面后随会话接口重新取得。
let csrfToken = "";

const SESSION_KEY = ["session"] as const;

/** 用登录、注册或退出接口返回的会话覆盖本地状态。 */
export function setSession(session: Session) {
  csrfToken = session.csrfToken ?? "";
  queryClient.setQueryData<Session>(SESSION_KEY, session);
}

export const api = createApi({
  csrfToken: () => csrfToken,
  onUnauthenticated: () => setSession({ authenticated: false }),
});

export const sessionQuery = queryOptions({
  queryKey: SESSION_KEY,
  staleTime: 5 * 60_000,
  queryFn: async (): Promise<Session> => {
    const session = await unwrap(api.GET("/api/shop/session"));
    csrfToken = session.csrfToken ?? "";
    return session;
  },
});

/** 写操作前调用：确保已经拿到当前会话的 CSRF 令牌。 */
export function ensureSession(): Promise<Session> {
  return queryClient.ensureQueryData(sessionQuery);
}

export const siteQuery = queryOptions({
  queryKey: ["site"] as const,
  staleTime: 60_000,
  queryFn: () => unwrap(api.GET("/api/shop/site")),
});

export const categoriesQuery = queryOptions({
  queryKey: ["categories"] as const,
  staleTime: 60_000,
  queryFn: async () => (await unwrap(api.GET("/api/shop/categories"))).items ?? [],
});

export function productsQuery(category: string, keyword: string) {
  return queryOptions({
    queryKey: ["products", category, keyword] as const,
    queryFn: async () => {
      const query = { ...(category ? { category } : {}), ...(keyword ? { q: keyword } : {}) };
      return (await unwrap(api.GET("/api/shop/products", { params: { query } }))).items ?? [];
    },
  });
}

export function productQuery(slug: string) {
  return queryOptions({
    queryKey: ["product", slug] as const,
    queryFn: () => unwrap(api.GET("/api/shop/products/{slug}", { params: { path: { slug } } })),
  });
}

/** 购物车里各规格的当前价格、库存与需填写的资料；已下架的规格不会返回。 */
export function quoteQuery(skuIds: number[]) {
  const ids = [...skuIds].sort((a, b) => a - b);
  return queryOptions({
    queryKey: ["quote", ids] as const,
    enabled: ids.length > 0,
    staleTime: 5_000,
    queryFn: async () => (await unwrap(api.POST("/api/shop/quote", { body: { skuIds: ids } }))).items ?? [],
  });
}

export function orderStatusQuery(orderNo: string) {
  return queryOptions({
    queryKey: ["order-status", orderNo] as const,
    staleTime: 0,
    queryFn: () => unwrap(api.GET("/api/shop/orders/{orderNo}/status", { params: { path: { orderNo } } })),
  });
}

export const useSite = () => useQuery(siteQuery);
export const useSession = () => useQuery(sessionQuery);

/** 订单是否还会自行变化（需要继续轮询）。 */
export function isPendingStatus(status: string | undefined): boolean {
  return status === "awaiting_payment_init" || status === "awaiting_payment" || status === "cancelling" || status === "paid";
}
