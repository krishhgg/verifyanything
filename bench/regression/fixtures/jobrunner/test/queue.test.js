import { test } from "node:test";
import assert from "node:assert/strict";
import { createQueue } from "../src/queue.js";
import { drain, runOnce } from "../src/worker.js";

function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

test("runs a job to completion", async () => {
  const queue = createQueue({ clock: fakeClock() });
  const id = queue.enqueue("email", { to: "a@example.com" });
  const outcomes = await drain(queue, { email: async (p) => `sent to ${p.to}` }, "w1");
  assert.deepEqual(outcomes, [{ jobId: id, outcome: "done" }]);
  assert.equal(queue.get(id).result, "sent to a@example.com");
});

test("a failed job waits for its backoff before the retry", async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const id = queue.enqueue("webhook", {});
  await runOnce(queue, { webhook: async () => { throw new Error("503"); } }, "w1");
  assert.equal(queue.claim("w1"), null);
  clock.advance(1000);
  assert.equal(queue.claim("w1").job.id, id);
});

test("an idempotency key returns the same job", () => {
  const queue = createQueue({ clock: fakeClock() });
  assert.equal(queue.enqueue("email", {}, { idempotencyKey: "k" }), queue.enqueue("email", {}, { idempotencyKey: "k" }));
});
