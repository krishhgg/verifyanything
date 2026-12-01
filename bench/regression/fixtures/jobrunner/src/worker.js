/** Claims one job and runs its handler. Returns what happened, or null when nothing was ready. */
export async function runOnce(queue, handlers, workerId) {
  const claimed = queue.claim(workerId);
  if (!claimed) return null;
  const { job, token } = claimed;
  const handler = handlers[job.name];
  // The key is the same for every attempt of a job, so a payment provider can tell a retry from a new charge.
  const ctx = { attempt: job.attempts, key: `job-${job.id}` };
  try {
    if (!handler) throw new Error(`no handler for ${job.name}`);
    const result = await handler(job.payload, ctx);
    return { jobId: job.id, outcome: queue.complete(job.id, token, result) ? "done" : "lost-lease" };
  } catch (err) {
    return { jobId: job.id, outcome: queue.fail(job.id, token, err.message) ? "failed" : "lost-lease" };
  }
}

/** Runs jobs until none are ready, whatever happened to the ones before. */
export async function drain(queue, handlers, workerId) {
  const outcomes = [];
  for (let r = await runOnce(queue, handlers, workerId); r; r = await runOnce(queue, handlers, workerId)) outcomes.push(r);
  return outcomes;
}
