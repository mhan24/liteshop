import { expect, it } from "vitest";
import { checkoutRequestIdentity } from "@/lib/checkout-request";

it("刷新报价和显示顺序可复用结算凭据，修改订单内容或账户后须另建凭据", () => {
  const first = { skuId: 1, unitPriceCents: 99, quantity: 1, inputValues: { region: "east", account: "shop" } };
  const second = { skuId: 2, unitPriceCents: 120, quantity: 2, inputValues: {} };
  const key = checkoutRequestIdentity(null, "A@Test.dev", " hello ", [first, second]);
  const refreshed = { ...first, unitPriceCents: 150, inputValues: { account: "shop", region: "east" } };
  expect(checkoutRequestIdentity(null, "a@test.dev", "hello", [second, refreshed])).toBe(key);
  expect(checkoutRequestIdentity(1, "a@test.dev", "hello", [first, second])).not.toBe(key);
  expect(checkoutRequestIdentity(null, "a@test.dev", "hello", [first, { ...second, quantity: 1 }])).not.toBe(key);
  expect(checkoutRequestIdentity(null, "a@test.dev", "hello", [{ ...first, inputValues: { region: "west", account: "shop" } }, second])).not.toBe(key);
  const initialCart = { ...first, cartLineId: "a".repeat(32) };
  const replacedCart = { ...first, cartLineId: "b".repeat(32) };
  expect(checkoutRequestIdentity(null, "a@test.dev", "hello", [initialCart]))
    .not.toBe(checkoutRequestIdentity(null, "a@test.dev", "hello", [replacedCart]));
});
