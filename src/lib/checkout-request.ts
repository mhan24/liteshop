/** A fresh quote must still recover the receipt for an order placed before the price changed. */
export function checkoutRequestIdentity(
  buyerId: number | null,
  email: string,
  note: string,
  items: { skuId: number; quantity: number; inputValues: Record<string, string> }[],
) {
  const requestedItems = items.map(({ skuId, quantity, inputValues }) => ({
    skuId,
    quantity,
    inputValues: Object.fromEntries(Object.keys(inputValues).sort().map((key) => [key, inputValues[key]])),
  })).sort((a, b) => a.skuId - b.skuId);
  return JSON.stringify([buyerId, email.trim().toLowerCase(), note.trim(), requestedItems]);
}
