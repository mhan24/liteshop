export const checkoutKeyPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

/** A fresh quote must still recover the receipt for an order placed before the price changed. */
export function checkoutRequestIdentity(
  buyerId: number | null,
  email: string,
  note: string,
  items: { skuId: number; cartLineId?: string; quantity: number; inputValues: Record<string, string> }[],
) {
  const requestedItems = items.map(({ skuId, cartLineId, quantity, inputValues }) => ({
    skuId,
    cartLineId,
    quantity,
    inputValues: Object.fromEntries(Object.keys(inputValues).sort().map((key) => [key, inputValues[key]])),
  })).sort((a, b) => a.skuId - b.skuId);
  return JSON.stringify([buyerId, email.trim().toLowerCase(), note.trim(), requestedItems]);
}
