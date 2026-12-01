import { randomUUID } from "node:crypto";

export function createQueue(options = {}) {
  const clock = options.clock ?? { now: () => Date.now() };
  const maxAttempts = options.maxAttempts ?? 3;
  const leaseMs = options.leaseMs ?? 30_000;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;

  const jobs = new Map();
  const byKey = new Map();
  const dead = [];
  let nextId = 1;

  function backoff(attempt) {
    return Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  }

  function bury(job, error) {
    job.status = "dead";
    job.lease = null;
    job.error = error;
    dead.push({ id: job.id, name: job.name, payload: job.payload, attempts: job.attempts, error });
  }

  return {
    enqueue(name, payload, { idempotencyKey } = {}) {
      if (idempotencyKey && byKey.has(idempotencyKey)) return byKey.get(idempotencyKey);
      const id = nextId++;
      jobs.set(id, { id, name, payload, status: "ready", runAt: clock.now(), attempts: 0, lease: null, result: undefined, error: undefined });
      if (idempotencyKey) byKey.set(idempotencyKey, id);
      return id;
    },

    claim(workerId) {
      const now = clock.now();
      let pick;
      for (const job of jobs.values()) {
        const ready = job.status === "ready" && job.runAt <= now;
        const leaseExpired = job.status === "running" && job.lease.expiresAt <= now;
        if (!ready && !leaseExpired) continue;
        if (leaseExpired && job.attempts >= maxAttempts) {
          bury(job, "lease expired on the last attempt");
          continue;
        }
        if (!pick || job.runAt < pick.runAt || (job.runAt === pick.runAt && job.id < pick.id)) pick = job;
      }
      if (!pick) return null;
      pick.status = "running";
      pick.attempts += 1;
      pick.lease = { owner: workerId, token: randomUUID(), expiresAt: now + leaseMs };
      return { job: { id: pick.id, name: pick.name, payload: pick.payload, attempts: pick.attempts }, token: pick.lease.token };
    },

    complete(jobId, token, result) {
      const job = jobs.get(jobId);
      if (!job || job.status !== "running" || job.lease.token !== token) return false;
      job.status = "done";
      job.result = result;
      job.lease = null;
      return true;
    },

    fail(jobId, token, error) {
      const job = jobs.get(jobId);
      if (!job || job.status !== "running" || job.lease.token !== token) return false;
      job.lease = null;
      job.error = String(error);
      if (job.attempts < maxAttempts) {
        job.status = "ready";
        job.runAt = clock.now() + backoff(job.attempts);
      } else {
        bury(job, String(error));
      }
      return true;
    },

    get(jobId) {
      const job = jobs.get(jobId);
      return job ? { ...job, lease: job.lease ? { ...job.lease } : null } : undefined;
    },

    deadLetters() {
      return dead.map((j) => ({ ...j }));
    },
  };
}
