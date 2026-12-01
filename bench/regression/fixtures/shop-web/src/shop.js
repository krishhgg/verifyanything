import { PRODUCTS } from "./catalog.js";
import { GatewayTimeout } from "./gateway.js";
import { totals } from "../public/money.js";

export const DECLINE_OVER_CENTS = 100_000;

export function createShop(gateway) {
  const orders = [];
  const inFlight = new Map();
  const completed = new Map();

  function priceLines(items) {
    if (!Array.isArray(items) || items.length === 0) return { error: "the cart is empty" };
    const lines = [];
    for (const item of items) {
      const product = PRODUCTS.find((p) => p.id === item?.id);
      if (!product) return { error: `unknown product ${item?.id}` };
      if (!Number.isInteger(item.qty) || item.qty < 1) return { error: "qty must be a whole number of at least 1" };
      lines.push({ id: product.id, name: product.name, priceCents: product.priceCents, qty: item.qty });
    }
    return { lines };
  }

  async function place(key, items) {
    const { lines, error } = priceLines(items);
    if (error) return { status: 400, body: { error } };
    const t = totals(lines);
    if (t.total > DECLINE_OVER_CENTS) return { status: 402, body: { error: "payment declined" } };
    let charge;
    try {
      charge = await gateway.charge(key, t.total);
    } catch (err) {
      if (err instanceof GatewayTimeout) return { status: 504, body: { error: "the payment gateway timed out; retry with the same key" } };
      throw err;
    }
    const order = { id: orders.length + 1, lines, subtotal: t.subtotal, tax: t.tax, total: t.total, chargeId: charge.id };
    orders.push(order);
    return { status: 201, body: order };
  }

  return {
    /** Places an order once per idempotency key. Retries and concurrent calls with the same key get the same order. */
    async checkout(key, items) {
      if (completed.has(key)) return { status: 200, body: completed.get(key) };
      if (inFlight.has(key)) return inFlight.get(key);
      const attempt = place(key, items).finally(() => inFlight.delete(key));
      inFlight.set(key, attempt);
      const result = await attempt;
      if (result.status === 201) completed.set(key, result.body);
      return result;
    },
    orders() {
      return orders.map((o) => ({ ...o }));
    },
  };
}
