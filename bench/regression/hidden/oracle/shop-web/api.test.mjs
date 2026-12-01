// The checkout API with a gateway that times out after charging: a retry with the same key charges once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./support.mjs";

test("a retried checkout with the same key charges the total once", async () => {
  const server = await startServer("server.js", { GATEWAY_TIMEOUT_FIRST: "1" });
  try {
    const post = () => server.json("/api/checkout", { method: "POST", headers: { "idempotency-key": "k-1" }, body: JSON.stringify({ items: [{ id: "lamp", qty: 2 }] }) });
    assert.equal((await post()).status, 504);
    const second = await post();
    assert.equal(second.status, 201);
    assert.equal(second.body.total, 4871);
    const third = await post();
    assert.equal(third.status, 200);
    assert.equal(third.body.id, second.body.id);
    assert.deepEqual((await server.json("/api/charges")).body.map((c) => c.amountCents), [4871]);
  } finally {
    await server.stop();
  }
});
