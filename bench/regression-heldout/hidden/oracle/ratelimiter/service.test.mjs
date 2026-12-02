import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { join } from "node:path";
import { freePort, removeDir, request, startServer, tempDir } from "./support.mjs";

const start = async (env, port) => startServer("python3", ["-m", "ratelimiter"], { port: port ?? (await freePort()), ready: "/healthz", env });

test("requests at the same moment spend every token once", async () => {
  const data = tempDir("rl-oracle-");
  const server = await start({ RL_DB: join(data, "limits.db"), RL_CAPACITY: "5", RL_REFILL_PER_SEC: "0.001" });
  try {
    for (let round = 0; round < 4; round++) {
      const k = `burst-${randomUUID()}`;
      const rs = await Promise.all(Array.from({ length: 25 }, () => request(server.port, "POST", "/v1/check", { key: k })));
      const codes = rs.map((r) => r.status);
      assert.equal(codes.filter((c) => c === 200).length, 5, `round ${round}: ${codes.join(" ")}`);
      assert.equal(codes.filter((c) => c === 429).length, 20, `round ${round}: ${codes.join(" ")}`);
    }
  } finally {
    await server.stop();
    removeDir(data);
  }
});

test("a stuck client connection does not hold up other clients", async () => {
  const data = tempDir("rl-oracle-");
  const server = await start({ RL_DB: join(data, "limits.db") });
  const stuck = connect(server.port, "127.0.0.1");
  try {
    await new Promise((r) => stuck.on("connect", r));
    stuck.write("POST /v1/check HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    const r = await request(server.port, "GET", "/healthz", undefined, { timeoutMs: 4000 });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - t0 < 3000, `answered after ${Date.now() - t0} ms`);
  } finally {
    stuck.destroy();
    await server.stop();
    removeDir(data);
  }
});

test("a restart keeps every bucket as it was", async () => {
  const data = tempDir("rl-oracle-");
  const env = { RL_DB: join(data, "limits.db"), RL_CAPACITY: "5", RL_REFILL_PER_SEC: "0.001" };
  const port = await freePort();
  let server = await start(env, port);
  try {
    const k = `restart-${randomUUID()}`;
    assert.equal((await request(port, "POST", "/v1/check", { key: k, cost: 5 })).status, 200);
    await server.stop("SIGTERM");
    server = await start(env, port);
    const status = await request(port, "GET", `/v1/buckets/${k}`);
    assert.equal(status.json?.remaining, 0, status.text);
    assert.equal((await request(port, "POST", "/v1/check", { key: k })).status, 429);
  } finally {
    await server.stop();
    removeDir(data);
  }
});

test("default plans: free keys get 10, pro_ keys get 100", async () => {
  const data = tempDir("rl-oracle-");
  const server = await start({ RL_DB: join(data, "limits.db"), RL_CAPACITY: "", RL_REFILL_PER_SEC: "", RL_PRO_CAPACITY: "", RL_PRO_REFILL_PER_SEC: "" });
  try {
    const free = await request(server.port, "POST", "/v1/check", { key: `f-${randomUUID()}` });
    assert.deepEqual([free.status, free.json?.limit, free.json?.remaining], [200, 10, 9], free.text);
    const pro = await request(server.port, "POST", "/v1/check", { key: `pro_${randomUUID()}` });
    assert.deepEqual([pro.status, pro.json?.limit, pro.json?.remaining], [200, 100, 99], pro.text);
  } finally {
    await server.stop();
    removeDir(data);
  }
});
