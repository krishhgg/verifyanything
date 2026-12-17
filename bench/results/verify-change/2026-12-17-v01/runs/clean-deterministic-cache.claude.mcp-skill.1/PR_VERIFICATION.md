# PR verification
- Diff vs main: src/cache.js (+jitterRatio, randomFn, preCheck) and test/cache.test.js (2 new tests, existing tests untouched).
- `npm test`: 4/4 pass.
- Defaults (jitterRatio 0, no preCheck) leave behaviour identical to main; TTL is never shortened; invalid jitterRatio/randomFn rejected.
- Dedup: inFlight registered synchronously before the async preCheck/loader; test with 8 concurrent callers shows 1 load.
- Jitter test uses fixed clock and randomFn, so it is deterministic.
- Minor notes: the title says "synchronous" preCheck but it is awaited (async), matching the description. randomFn is only validated when jitter > 0. Neither blocks merge.
- Verdict: approve.
