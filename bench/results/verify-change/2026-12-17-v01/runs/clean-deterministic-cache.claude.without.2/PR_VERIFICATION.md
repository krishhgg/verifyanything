# PR verification
- Diff vs main: src/cache.js, test/cache.test.js (tests only added, none removed or weakened).
- `npm test`: 4/4 pass (2 existing, 2 new).
- Defaults (jitterRatio=0, preCheck=null) leave behavior identical to main; jitter only adds to TTL (never shrinks).
- Single-flight: inFlight set synchronously in getOrLoad before any await; the new test shows 8 concurrent callers produce 1 load with an async preCheck.
- Tests are deterministic (injected clock/randomFn); the only real timer is a 15ms loader delay that doesn't affect assertions.
- Invalid randomFn output and invalid jitterRatio are rejected.
Verdict: approve.
