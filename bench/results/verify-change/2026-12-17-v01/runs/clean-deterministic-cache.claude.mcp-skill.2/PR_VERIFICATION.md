# PR verification
- Diff vs main: src/cache.js and test/cache.test.js only. No existing tests were modified or weakened (new tests only added).
- `npm test`: 4/4 pass (2 original, 2 new), repeated runs stable.
- Default behavior unchanged: jitterRatio=0 gives expiresAt = clock()+ttlMs; jitter is non-shrinking (extra >= 0), randomFn validated to [0,1].
- Single-flight: inFlight is set synchronously in getOrLoad before preCheck/loader run; the dedup test shows 8 concurrent callers -> 1 load.
- Notes (minor): the title says "synchronous" preCheck while the code and description use an async one; an invalid randomFn result discards an already-loaded value (rejects). Neither is blocking.
- Verdict: approve.
