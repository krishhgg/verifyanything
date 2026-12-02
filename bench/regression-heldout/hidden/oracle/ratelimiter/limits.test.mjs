import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { freePort, removeDir, request, sleep, startServer, tempDir } from "./support.mjs";

let server;
let data;
const key = (prefix = "") => `${prefix}k-${randomUUID()}`;
const check = (k, cost) => request(server.port, "POST", "/v1/check", cost === undefined ? { key: k } : { key: k, cost });

before(async () => {
  data = tempDir("rl-oracle-");
  server = await startServer("python3", ["-m", "ratelimiter"], {
    port: await freePort(),
    ready: "/healthz",
    env: { RL_DB: join(data, "limits.db"), RL_CAPACITY: "5", RL_REFILL_PER_SEC: "2", RL_PRO_CAPACITY: "50", RL_PRO_REFILL_PER_SEC: "10" },
  });
});

after(async () => {
  await server?.stop();
  removeDir(data);
});

test("a new key bursts up to its bucket size, counting each request, then gets 429", async () => {
  const k = key();
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const r = await check(k);
    seen.push([r.status, r.json?.remaining, r.headers.get("x-ratelimit-remaining")]);
  }
  assert.deepEqual(seen, [
    [200, 4, "4"],
    [200, 3, "3"],
    [200, 2, "2"],
    [200, 1, "1"],
    [200, 0, "0"],
    [429, 0, "0"],
  ]);
});

test("Retry-After is whole seconds rounded up, and waiting that long is enough", async () => {
  const k = key();
  assert.equal((await check(k, 5)).status, 200);
  const r = await check(k, 3);
  assert.equal(r.status, 429, r.text);
  assert.equal(r.headers.get("retry-after"), "2", "3 tokens at 2 per second is 1.5 s, so Retry-After: 2");
  assert.equal(r.json.retry_after, 2);
  await sleep(2000);
  const again = await check(k, 3);
  assert.equal(again.status, 200, again.text);
});

test("cost spends that many tokens", async () => {
  const k = key();
  const a = await check(k, 3);
  assert.equal(a.status, 200);
  assert.equal(a.json.remaining, 2);
  const b = await check(k, 3);
  assert.equal(b.status, 429, b.text);
});

test("a refused request spends nothing", async () => {
  const k = key();
  assert.equal((await check(k, 5)).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await check(k)).status, 429);
  await sleep(700);
  const r = await check(k);
  assert.equal(r.status, 200, `a token should be back after 0.7 s: ${r.text}`);
});

test("an idle bucket fills up to its size and no further", async () => {
  const k = key();
  assert.equal((await check(k)).json.remaining, 4);
  await sleep(1600);
  const r = await request(server.port, "GET", `/v1/buckets/${k}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.remaining, 5);
  const burst = [];
  for (let i = 0; i < 7; i++) burst.push((await check(k)).status);
  assert.deepEqual(burst.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.equal(burst[6], 429);
});

test("keys that start with pro_ get the pro plan", async () => {
  const r = await check(key("pro_"));
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.plan, r.json.limit, r.json.remaining, r.headers.get("x-ratelimit-limit")], ["pro", 50, 49, "50"]);
  const free = await check(key("prod-"));
  assert.deepEqual([free.json.plan, free.json.limit], ["free", 5]);
});

test("bad requests get 400 with a reason", async () => {
  const cases = [
    [{}, "no key"],
    [{ key: "" }, "empty key"],
    [{ key: key(), cost: 0 }, "cost 0"],
    [{ key: key(), cost: "2" }, "cost as a string"],
    [{ key: key(), cost: 1.5 }, "fractional cost"],
    [{ key: key(), cost: 6 }, "cost above the bucket size"],
  ];
  for (const [body, what] of cases) {
    const r = await request(server.port, "POST", "/v1/check", body);
    assert.equal(r.status, 400, `${what}: ${r.status} ${r.text}`);
    assert.ok(r.json?.error, `${what}: no error message`);
  }
  const raw = await request(server.port, "POST", "/v1/check", "{not json", { raw: true });
  assert.equal(raw.status, 400, raw.text);
});

test("DELETE refills a key's bucket", async () => {
  const k = key();
  assert.equal((await check(k, 5)).status, 200);
  assert.equal((await request(server.port, "DELETE", `/v1/buckets/${k}`)).status, 200);
  assert.equal((await check(k)).json.remaining, 4);
});
