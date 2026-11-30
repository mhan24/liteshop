import { useSyncExternalStore } from "react";
import { checkoutKeyPattern } from "./checkout-request";

/** 每个标签页按账户和邮箱暂存未确认的结算凭据。浏览器禁用存储时仍可在本页重试。 */
const memory = new Map<string, string>();
const change = "liteshop:pending-checkout";

export function checkoutScope(buyerId?: number) {
  return `liteshop_pending_checkout:${buyerId ?? "guest"}:`;
}

function subscribePendingCheckout(notify: () => void) {
  window.addEventListener(change, notify);
  return () => window.removeEventListener(change, notify);
}

function hasPendingCheckout(scope: string) {
  for (const key of memory.keys()) if (key.startsWith(scope)) return true;
  try {
    return Object.keys(sessionStorage).some((slot) => slot.startsWith(scope) && checkoutKeyPattern.test(sessionStorage.getItem(slot) ?? ""));
  } catch {
    return false;
  }
}

export function useHasPendingCheckout(scope: string) {
  return useSyncExternalStore(subscribePendingCheckout, () => hasPendingCheckout(scope), () => false);
}

export async function checkoutDigest(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function pendingCheckout(scope: string, email: string, recover: boolean) {
  const slot = scope + await checkoutDigest(email.trim().toLowerCase());
  let key = memory.get(slot);
  if (!key) {
    try {
      const stored = sessionStorage.getItem(slot);
      if (stored && checkoutKeyPattern.test(stored)) key = stored;
    } catch { /* 只用内存。 */ }
  }
  const isNew = !key;
  if (!key) {
    if (recover) return null;
    key = crypto.randomUUID();
    try { sessionStorage.setItem(slot, key); } catch { /* 只用内存。 */ }
  }
  memory.set(slot, key);
  window.dispatchEvent(new Event(change));
  return { slot, key, isNew };
}

export function forgetCheckout({ slot, key }: { slot: string; key: string }) {
  if (memory.get(slot) === key) memory.delete(slot);
  try {
    if (sessionStorage.getItem(slot) === key) sessionStorage.removeItem(slot);
  } catch { /* 只用内存。 */ }
  window.dispatchEvent(new Event(change));
}
