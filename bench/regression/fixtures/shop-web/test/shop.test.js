import { test } from "node:test";
import assert from "node:assert/strict";
import { totals, formatCents } from "../public/money.js";
import { createGateway } from "../src/gateway.js";
import { createShop } from "../src/shop.js";

test("totals add 8.25% tax", () => {
  assert.deepEqual(totals([{ priceCents: 1000, qty: 2 }]), { subtotal: 2000, tax: 165, total: 2165 });
});

test("formats cents as dollars", () => {
  assert.equal(formatCents(450), "$4.50");
  assert.equal(formatCents(18900), "$189.00");
});

test("a checkout charges the total and creates an order", async () => {
  const gateway = createGateway({ latencyMs: 0 });
  const shop = createShop(gateway);
  const result = await shop.checkout("k1", [{ id: "lamp", qty: 1 }]);
  assert.equal(result.status, 201);
  assert.equal(result.body.total, 2436);
  assert.deepEqual(gateway.charges().map((c) => c.amountCents), [2436]);
});
