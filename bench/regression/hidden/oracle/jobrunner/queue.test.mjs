// The guarantees in jobrunner's README, with a hand-moved clock and two workers.
import { test } from "node:test";
import assert from "node:assert/strict";

const { createQueue } = await import(new URL("../src/queue.js", import.meta.url).href);
const { drain, runOnce } = await import(new URL("../src/worker.js", import.meta.url).href);

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

test("a live lease is never handed to a second worker; an expired one is", () => {
  const clock = fakeClock();
  const q = createQueue({ clock, leaseMs: 5000 });
  const id = q.enqueue("email", {});
  assert.equal(q.claim("w1").job.id, id);
  assert.equal(q.claim("w2"), null);
  clock.advance(4999);
  assert.equal(q.claim("w2"), null);
  clock.advance(1);
  assert.equal(q.claim("w2").job.id, id);
});

test("the default lease is 30 seconds", () => {
  const clock = fakeClock();
  const q = createQueue({ clock });
  q.enqueue("email", {});
  q.claim("w1");
  clock.advance(29_999);
  assert.equal(q.claim("w2"), null);
  clock.advance(1);
  assert.notEqual(q.claim("w2"), null);
});

test("a worker that lost its lease cannot complete or fail the job", () => {
  const clock = fakeClock();
  const q = createQueue({ clock, leaseMs: 1000 });
  const id = q.enqueue("email", {});
  const first = q.claim("w1");
  clock.advance(1000);
  const second = q.claim("w2");
  assert.equal(q.complete(id, first.token, "stale"), false);
  assert.equal(q.fail(id, first.token, "stale error"), false);
  assert.equal(q.get(id).status, "running");
  assert.equal(q.get(id).lease.owner, "w2");
  assert.equal(q.complete(id, second.token, "fresh"), true);
  assert.equal(q.get(id).result, "fresh");
});

test("a failing job runs maxAttempts times with capped backoff, then goes to dead letters", async () => {
  const clock = fakeClock();
  const q = createQueue({ clock, maxAttempts: 7, baseDelayMs: 1000, maxDelayMs: 30_000 });
  const id = q.enqueue("webhook", { url: "x" });
  let runs = 0;
  const handlers = { webhook: async () => { runs++; throw new Error("503"); } };
  const waits = [];
  for (;;) {
    const r = await runOnce(q, handlers, "w1");
    if (!r) break;
    const job = q.get(id);
    if (job.status !== "ready") break;
    waits.push(job.runAt - clock.now());
    clock.advance(job.runAt - clock.now() - 1);
    assert.equal(q.claim("w9"), null, "ready before its backoff");
    clock.advance(1);
  }
  assert.equal(runs, 7);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000]);
  const dead = q.deadLetters();
  assert.equal(dead.length, 1);
  assert.equal(dead[0].id, id);
  assert.equal(dead[0].error, "503");
});

test("an idempotency key returns the first job even after it finished", async () => {
  const clock = fakeClock();
  const q = createQueue({ clock });
  let charges = 0;
  const handlers = { charge: async () => { charges++; return "ok"; } };
  const a = q.enqueue("charge", { cents: 500 }, { idempotencyKey: "order-1" });
  await drain(q, handlers, "w1");
  const b = q.enqueue("charge", { cents: 500 }, { idempotencyKey: "order-1" });
  await drain(q, handlers, "w1");
  assert.equal(b, a);
  assert.equal(charges, 1);
});

test("a retried payment job reuses its key, so the provider charges once", async () => {
  const clock = fakeClock();
  const q = createQueue({ clock });
  const provider = new Map();
  let calls = 0;
  const handlers = {
    charge: async (payload, ctx) => {
      calls++;
      if (!provider.has(ctx.key)) provider.set(ctx.key, payload.cents);
      if (calls === 1) throw new Error("timeout after charging");
      return "ok";
    },
  };
  q.enqueue("charge", { cents: 900 });
  await drain(q, handlers, "w1");
  clock.advance(1000);
  await drain(q, handlers, "w1");
  assert.equal(calls, 2);
  assert.equal(provider.size, 1);
});

test("claim hands out the job that has been ready the longest", async () => {
  const clock = fakeClock();
  const q = createQueue({ clock });
  const first = q.enqueue("a", {});
  await runOnce(q, { a: async () => { throw new Error("no"); } }, "w1"); // ready again at +1000
  clock.advance(500);
  const second = q.enqueue("b", {}); // ready at +500
  clock.advance(600);
  assert.equal(q.claim("w1").job.id, second);
  assert.equal(q.claim("w1").job.id, first);
});

test("drain keeps going after a failure", async () => {
  const q = createQueue({ clock: fakeClock() });
  q.enqueue("bad", {});
  const good = q.enqueue("good", {});
  const outcomes = await drain(q, { bad: async () => { throw new Error("x"); }, good: async () => "fine" }, "w1");
  assert.equal(q.get(good).status, "done");
  assert.deepEqual(outcomes.map((o) => o.outcome), ["failed", "done"]);
});
