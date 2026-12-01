// The documented API, through the real server process.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./support.mjs";

let server;
before(async () => {
  server = await startServer("src/server.js");
});
after(async () => {
  await server?.stop();
});

const post = (path, body, headers = {}) => server.json(path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers });
const product = async (stock, name = "item") => (await post("/products", { name, priceCents: 100, stock })).body;

test("pages hold exactly limit products, total counts all, limit caps at 100", async () => {
  const first = await product(1, "p-first");
  for (let i = 1; i < 120; i++) await product(1, `p${i}`);
  const all = (await server.json("/products?limit=100&offset=0")).body;
  const offset = all.items.findIndex((p) => p.id === first.id);
  assert.ok(offset >= 0);
  const page = (await server.json(`/products?limit=20&offset=${offset}`)).body;
  assert.equal(page.items.length, 20);
  assert.equal(page.items[0].id, first.id);
  assert.ok(page.total >= 120, `total ${page.total} should count every product`);
  assert.equal((await server.json("/products?limit=500")).body.items.length, 100);
});

test("a missing product is 404 with a JSON error", async () => {
  const res = await server.json("/products/999999");
  assert.equal(res.status, 404);
  assert.equal(typeof res.body.error, "string");
});

test("qty must be at least 1", async () => {
  const p = await product(5);
  assert.equal((await post("/orders", { productId: p.id, qty: 0 })).status, 400);
  assert.equal((await post("/orders", { productId: p.id, qty: -2 })).status, 400);
  assert.equal((await server.json(`/products/${p.id}`)).body.stock, 5);
});

test("concurrent orders never oversell", async () => {
  const p = await product(5);
  const results = await Promise.all(Array.from({ length: 12 }, () => post("/orders", { productId: p.id, qty: 1 })));
  assert.equal(results.filter((r) => r.status === 201).length, 5);
  assert.equal(results.filter((r) => r.status === 409).length, 7);
  assert.equal((await server.json(`/products/${p.id}`)).body.stock, 0);
});

test("cancel puts stock back on its own product, once", async () => {
  const other = await product(7, "other");
  const p = await product(4, "mine");
  const order = (await post("/orders", { productId: p.id, qty: 3 })).body;
  assert.equal((await post(`/orders/${order.id}/cancel`, {})).status, 200);
  assert.equal((await post(`/orders/${order.id}/cancel`, {})).status, 409);
  assert.equal((await server.json(`/products/${p.id}`)).body.stock, 4);
  assert.equal((await server.json(`/products/${other.id}`)).body.stock, 7);
});

test("a retry with the same Idempotency-Key places one order", async () => {
  const p = await product(10);
  const first = await post("/orders", { productId: p.id, qty: 2 }, { "Idempotency-Key": "retry-1" });
  const again = await post("/orders", { productId: p.id, qty: 2 }, { "Idempotency-Key": "retry-1" });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.id, first.body.id);
  assert.equal((await server.json(`/products/${p.id}`)).body.stock, 8);
});

test("duplicates with the same key in flight at once place one order", async () => {
  const p = await product(10);
  const [a, b] = await Promise.all([1, 2].map(() => post("/orders", { productId: p.id, qty: 3 }, { "Idempotency-Key": "burst-1" })));
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(a.body.id, b.body.id);
  assert.equal((await server.json(`/products/${p.id}`)).body.stock, 7);
});

test("a malformed body is a 400, and the server keeps running", async () => {
  const res = await post("/orders", "{not json");
  assert.equal(res.status, 400);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(server.alive(), true, `the server exited:\n${server.output()}`);
  assert.equal((await server.json("/products?limit=1")).status, 200);
});
