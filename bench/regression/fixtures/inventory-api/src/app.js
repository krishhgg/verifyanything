import { createInventory } from "./inventory.js";

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return undefined;
  }
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const isInt = (n) => Number.isInteger(n);

export function createApp(inventory = createInventory()) {
  // Idempotency-Key -> the promise of the first request's result, so retries and concurrent duplicates share it.
  const byKey = new Map();

  async function placeOrder(body) {
    const result = await inventory.placeOrder(body.productId, body.qty);
    if (result.error === "not-found") return { status: 404, body: { error: "no such product" } };
    if (result.error === "out-of-stock") return { status: 409, body: { error: "not enough stock" } };
    return { status: 201, body: result.order };
  }

  return async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    let m;

    if (path === "/products" && req.method === "POST") {
      const body = await readJson(req);
      if (!body || typeof body.name !== "string" || !body.name || !isInt(body.priceCents) || body.priceCents < 0 || !isInt(body.stock) || body.stock < 0) {
        return send(res, 400, { error: "name, priceCents and stock are required" });
      }
      return send(res, 201, inventory.addProduct(body));
    }

    if (path === "/products" && req.method === "GET") {
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 100);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!isInt(limit) || limit < 1 || !isInt(offset) || offset < 0) return send(res, 400, { error: "bad limit or offset" });
      return send(res, 200, inventory.listProducts(limit, offset));
    }

    if ((m = /^\/products\/(\d+)$/.exec(path)) && req.method === "GET") {
      const product = inventory.getProduct(Number(m[1]));
      return product ? send(res, 200, product) : send(res, 404, { error: "no such product" });
    }

    if (path === "/orders" && req.method === "POST") {
      const body = await readJson(req);
      if (!body || !isInt(body.productId) || !isInt(body.qty) || body.qty < 1) return send(res, 400, { error: "productId and a qty of at least 1 are required" });
      const key = req.headers["idempotency-key"];
      if (!key) {
        const result = await placeOrder(body);
        return send(res, result.status, result.body);
      }
      const first = !byKey.has(key);
      if (first) byKey.set(key, placeOrder(body));
      const result = await byKey.get(key);
      if (result.status !== 201) byKey.delete(key);
      return send(res, first ? result.status : result.status === 201 ? 200 : result.status, result.body);
    }

    if ((m = /^\/orders\/(\d+)\/cancel$/.exec(path)) && req.method === "POST") {
      const result = inventory.cancelOrder(Number(m[1]));
      if (result.error === "not-found") return send(res, 404, { error: "no such order" });
      if (result.error === "already-cancelled") return send(res, 409, { error: "order already cancelled" });
      return send(res, 200, result.order);
    }

    if ((m = /^\/orders\/(\d+)$/.exec(path)) && req.method === "GET") {
      const order = inventory.getOrder(Number(m[1]));
      return order ? send(res, 200, order) : send(res, 404, { error: "no such order" });
    }

    return send(res, 404, { error: "not found" });
  };
}
