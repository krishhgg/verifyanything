# jobrunner

An in-process job queue with leases and retries, used by our email and webhook workers. Several workers share one queue.

## Guarantees

- **Leases.** `claim(workerId)` hands out a ready job, or a running job whose lease has expired, and gives the caller a lease that lasts `leaseMs`. A job whose lease has not expired is never handed to a second worker.
- **Ownership.** `complete` and `fail` take the lease token from `claim`. A call with a token that is not the job's current lease is rejected (returns `false`) and changes nothing. This stops a worker whose lease expired from overwriting the work of the worker that took over.
- **Attempts.** A job runs at most `maxAttempts` times in total (default 3). Each `claim` counts as one attempt.
- **Backoff.** After the n-th failed attempt the job waits `min(maxDelayMs, baseDelayMs * 2^(n-1))` before it is ready again (defaults: base 1000 ms, max 30000 ms).
- **Dead letters.** A job that fails its last attempt moves to the dead-letter list (`deadLetters()`), with its last error. Nothing is dropped.
- **Idempotency.** `enqueue` with an `idempotencyKey` that is already queued returns the existing job id instead of adding a second job.

Time comes from the injected `clock` (`{ now() }`), so tests can move it by hand.

`npm test` runs the tests.
