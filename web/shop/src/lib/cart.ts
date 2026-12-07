import { useSyncExternalStore } from "react";

export interface CartLine {
  skuId: number;
  quantity: number;
}

/** 与服务端结账限制一致：最多 20 种规格，每种最多 99 件。 */
export const MAX_CART_LINES = 20;
export const MAX_LINE_QUANTITY = 99;

const STORAGE_KEY = "ls_cart_v1";

function clamp(quantity: number): number {
  if (!Number.isFinite(quantity)) return 1;
  return Math.min(MAX_LINE_QUANTITY, Math.max(1, Math.trunc(quantity)));
}

/** 解析持久化的购物车；任何不合法的内容都被丢弃，而不是让页面崩溃。 */
export function parseCart(raw: string | null): CartLine[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const seen = new Set<number>();
    const lines: CartLine[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const { skuId, quantity } = entry as Record<string, unknown>;
      if (typeof skuId !== "number" || !Number.isInteger(skuId) || skuId <= 0 || seen.has(skuId)) continue;
      if (typeof quantity !== "number") continue;
      seen.add(skuId);
      lines.push({ skuId, quantity: clamp(quantity) });
      if (lines.length >= MAX_CART_LINES) break;
    }
    return lines;
  } catch {
    return [];
  }
}

/** 加入购物车；同一规格累加数量。种类已满时返回 null。 */
export function addLine(lines: CartLine[], skuId: number, quantity: number): CartLine[] | null {
  const existing = lines.find((l) => l.skuId === skuId);
  if (existing) {
    return lines.map((l) => (l.skuId === skuId ? { ...l, quantity: clamp(l.quantity + quantity) } : l));
  }
  if (lines.length >= MAX_CART_LINES) return null;
  return [...lines, { skuId, quantity: clamp(quantity) }];
}

export function setLineQuantity(lines: CartLine[], skuId: number, quantity: number): CartLine[] {
  return lines.map((l) => (l.skuId === skuId ? { ...l, quantity: clamp(quantity) } : l));
}

export function removeLine(lines: CartLine[], skuId: number): CartLine[] {
  return lines.filter((l) => l.skuId !== skuId);
}

// ---- 浏览器里的单例存储 ----

let snapshot: CartLine[] | null = null;
const listeners = new Set<() => void>();

function read(): CartLine[] {
  if (snapshot === null) {
    try {
      snapshot = parseCart(localStorage.getItem(STORAGE_KEY));
    } catch {
      snapshot = [];
    }
  }
  return snapshot;
}

function write(lines: CartLine[]) {
  snapshot = lines;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(lines));
  } catch {
    // 隐私模式下无法持久化：购物车仍在本次会话的内存里可用。
  }
  listeners.forEach((fn) => fn());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // 其他标签页修改购物车时同步过来。
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    snapshot = parseCart(event.newValue);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export const cart = {
  lines: read,
  /** 返回 false 表示购物车种类已满。 */
  add(skuId: number, quantity: number): boolean {
    const next = addLine(read(), skuId, quantity);
    if (!next) return false;
    write(next);
    return true;
  },
  setQuantity: (skuId: number, quantity: number) => write(setLineQuantity(read(), skuId, quantity)),
  remove: (skuId: number) => write(removeLine(read(), skuId)),
  clear: () => write([]),
};

export function useCart(): CartLine[] {
  return useSyncExternalStore(subscribe, read, read);
}
