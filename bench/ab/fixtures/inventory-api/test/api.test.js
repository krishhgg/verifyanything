import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";

async function withServer(fn) {
  const server = createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(call);
  } finally {
    server.close();
  }
}

test("creates and fetches a product", async () => {
  await withServer(async (call) => {
    const created = await call("POST", "/products", { name: "Lamp", priceCents: 2500, stock: 3 });
    assert.equal(created.status, 201);
    const got = await call("GET", `/products/${created.body.id}`);
    assert.equal(got.body.name, "Lamp");
  });
});

test("an order takes stock and a cancel gives it back", async () => {
  await withServer(async (call) => {
    const p = (await call("POST", "/products", { name: "Lamp", priceCents: 2500, stock: 3 })).body;
    const order = await call("POST", "/orders", { productId: p.id, qty: 2 });
    assert.equal(order.status, 201);
    assert.equal((await call("GET", `/products/${p.id}`)).body.stock, 1);
    await call("POST", `/orders/${order.body.id}/cancel`);
    assert.equal((await call("GET", `/products/${p.id}`)).body.stock, 3);
  });
});

test("rejects an order larger than the stock", async () => {
  await withServer(async (call) => {
    const p = (await call("POST", "/products", { name: "Lamp", priceCents: 2500, stock: 1 })).body;
    assert.equal((await call("POST", "/orders", { productId: p.id, qty: 5 })).status, 409);
  });
});
