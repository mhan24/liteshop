import { createApi, isApiError, unwrap, type Schemas } from "@liteshop/shared";
import { QueryClient, queryOptions, useQuery } from "@tanstack/react-query";

export type AdminSession = Schemas["AdminSessionDTO"];
export type OrderSummary = Schemas["AdminOrderSummaryDTO"];
export type AdminOrder = Schemas["AdminOrderDTO"];
export type OrderItem = Schemas["OrderItemDTO"];
export type Payment = Schemas["PaymentDTO"];
export type WorkbenchCase = Schemas["WorkbenchCaseDTO"];
export type Category = Schemas["CategoryDTO"];
export type Product = Schemas["AdminProductDTO"];
export type Sku = Schemas["AdminSkuDTO"];
export type Settings = Schemas["SettingsDTO"];
export type SecretInput = Schemas["SecretDTO"];

export const PAGE_SIZE = 20;

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: 1, refetchOnWindowFocus: true } },
});

// CSRF 令牌只放在内存里：刷新页面后随会话接口重新取得。
let csrfToken = "";

const SESSION_KEY = ["session"] as const;

/** 登录、改密后写入新会话；传 null 表示已退出，同时丢弃所有后台数据缓存。 */
export function setSession(session: AdminSession | null) {
  csrfToken = session?.csrfToken ?? "";
  queryClient.setQueryData<AdminSession | null>(SESSION_KEY, session);
  if (!session) queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
}

export const api = createApi({
  csrfToken: () => csrfToken,
  // 会话过期：回到登录页。
  onUnauthenticated: () => setSession(null),
});

export const sessionQuery = queryOptions({
  queryKey: SESSION_KEY,
  staleTime: 5 * 60_000,
  retry: false,
  queryFn: async (): Promise<AdminSession | null> => {
    try {
      const session = await unwrap(api.GET("/api/admin/session"));
      csrfToken = session.csrfToken;
      return session;
    } catch (error) {
      if (isApiError(error, "UNAUTHENTICATED")) return null;
      throw error;
    }
  },
});

export const useSession = () => useQuery(sessionQuery);

/** 当前登录者是否是店主（设置、退款与账号管理仅店主可用）。 */
export function useIsOwner(): boolean {
  return useSession().data?.role === "owner";
}

/** 刷新除会话外的所有数据：写操作之后调用，保证各页面看到的是最新状态与版本号。 */
export function refreshAll(): Promise<void> {
  return queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
}

/** 把「12.5」这样的美元金额解析为分；格式不对时返回 null。 */
export function parseCents(input: string): number | null {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

/** 分 → 表单里可编辑的美元金额（不带千分位）。 */
export function centsToInput(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
