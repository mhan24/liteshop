import { newIdempotencyKey } from "@liteshop/shared";

// 这里的内容都只放 sessionStorage：关闭标签页即清除，不在共用设备上长期留存。

function readJSON<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJSON(key: string, value: unknown) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 无法持久化时功能降级：买家需要手动输入查单凭据。
  }
}

function remove(key: string) {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // 同上。
  }
}

// ---- 游客查单凭据 ----

export interface OrderCredentials {
  email: string;
  password: string;
}

const credKey = (orderNo: string) => `ls_order_${orderNo}`;

export function loadCredentials(orderNo: string): OrderCredentials | null {
  const value = readJSON<Partial<OrderCredentials>>(credKey(orderNo));
  return value && typeof value.email === "string" && typeof value.password === "string"
    ? { email: value.email, password: value.password }
    : null;
}

export const saveCredentials = (orderNo: string, creds: OrderCredentials) => writeJSON(credKey(orderNo), creds);
export const clearCredentials = (orderNo: string) => remove(credKey(orderNo));

// ---- 结账草稿与幂等键 ----

export interface CheckoutDraft {
  email: string;
  /** skuId → 字段名 → 买家填写的值。 */
  inputs: Record<string, Record<string, string>>;
}

const DRAFT_KEY = "ls_checkout_draft";
const INTENT_KEY = "ls_checkout_intent";

export function loadDraft(): CheckoutDraft {
  const value = readJSON<Partial<CheckoutDraft>>(DRAFT_KEY);
  return {
    email: typeof value?.email === "string" ? value.email : "",
    inputs: value?.inputs && typeof value.inputs === "object" ? value.inputs : {},
  };
}

export const saveDraft = (draft: CheckoutDraft) => writeJSON(DRAFT_KEY, draft);

/**
 * 返回本次结账意图的幂等键。提交内容（fingerprint）不变时复用同一个键，
 * 这样网络超时后的重试不会生成第二张订单；内容变了就是新的意图。
 */
export function idempotencyKeyFor(fingerprint: string): string {
  const saved = readJSON<{ fingerprint?: string; key?: string }>(INTENT_KEY);
  if (saved?.fingerprint === fingerprint && typeof saved.key === "string") return saved.key;
  const key = newIdempotencyKey();
  writeJSON(INTENT_KEY, { fingerprint, key });
  return key;
}

/** 下单成功后调用：清掉草稿与幂等键，下一次结账是全新的意图。 */
export function finishCheckout() {
  remove(DRAFT_KEY);
  remove(INTENT_KEY);
}
