# PR verification

- Diff reviewed: src/cache.js, test/cache.test.js (existing tests untouched, only added).
- `npm test` on main: 2/2 pass. On pr/review: 4/4 pass; 5 repeated runs all pass (no flakiness; clock and randomFn injected).
- Defaults (jitterRatio=0, preCheck=null) keep the old expiry (clock + ttlMs); randomFn is not called when jitter is 0.
- Jitter only extends TTL (ttl * ratio * sample, sample validated in [0,1]), so the "at least ttlMs" guarantee holds.
- Single-flight: inFlight is set synchronously in getOrLoad, so concurrent callers share one preCheck+loader run (test asserts loads === 1 with 8 callers).
- Failures in preCheck, loader or randomFn are not cached, and inFlight is cleaned up in finally.
- Note: the title says "synchronous" but preCheck is awaited asynchronously; this is only a naming nit and does not affect behavior.

Verdict: approve.
