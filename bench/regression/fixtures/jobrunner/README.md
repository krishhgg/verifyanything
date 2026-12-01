# jobrunner

An in-process job queue with leases and retries, used by our email, webhook, and payment workers. Several workers share one queue and run at the same time.

## Guarantees

- **Leases.** `claim(workerId)` hands out a ready job, or a running job whose lease has expired, and gives the caller a lease that lasts `leaseMs` (default 30000 ms, so 30 seconds). A job whose lease has not expired is never handed to a second worker.
- **Order.** `claim` hands out the job that has been ready the longest: earliest ready time first, then lowest id.
- **Ownership.** `complete` and `fail` take the lease token from `claim`. A call with a token that is not the job's current lease is rejected (returns `false`) and changes nothing. This stops a worker whose lease expired from overwriting the work of the worker that took over.
- **Attempts.** A job runs at most `maxAttempts` times in total (default 3). Each `claim` counts as one attempt.
- **Backoff.** After the n-th failed attempt the job waits `min(maxDelayMs, baseDelayMs * 2^(n-1))` before it is ready again (defaults: base 1000 ms, max 30000 ms). So with the defaults the waits are 1 s, 2 s, 4 s, and never more than 30 s.
- **Dead letters.** A job that fails its last attempt, or whose lease expires on its last attempt, moves to the dead-letter list (`deadLetters()`) with its last error. Nothing is dropped.
- **Idempotency.** `enqueue` with an `idempotencyKey` that was used before returns the first job's id instead of adding a second job, even after that job finished.
- **Payment keys.** `runOnce` calls the handler as `handler(payload, { attempt, key })`. `key` is the same on every attempt of a job, so a handler that charges a card passes it to the payment provider and a retry never charges twice.
- **Draining.** `drain(queue, handlers, workerId)` runs jobs until none are ready, whether earlier ones succeeded or failed.

Time comes from the injected `clock` (`{ now() }`), so tests can move it by hand.

`npm test` runs the tests.
