import { PRODUCTS } from "./catalog.js";

async function readBody(req) {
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

export async function handleApi(shop, gateway, req, res) {
  const path = new URL(req.url, "http://localhost").pathname;

  if (path === "/api/products" && req.method === "GET") return send(res, 200, PRODUCTS);
  if (path === "/api/orders" && req.method === "GET") return send(res, 200, shop.orders());
  if (path === "/api/charges" && req.method === "GET") return send(res, 200, gateway.charges());

  if (path === "/api/checkout" && req.method === "POST") {
    const key = req.headers["idempotency-key"];
    if (!key) return send(res, 400, { error: "an Idempotency-Key header is required" });
    const body = await readBody(req);
    if (!body) return send(res, 400, { error: "the body must be JSON" });
    const result = await shop.checkout(key, body.items);
    return send(res, result.status, result.body);
  }

  return send(res, 404, { error: "not found" });
}
