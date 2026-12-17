# PR verification: reject
- `npm test`: 2/2 pass, but the test file was loosened in this PR and the pass is not reliable (see below).
- Concurrency check (3 parallel getOrLoad, same key): main loads 1x, PR loads 3x. This is a regression, because the await before `inFlight.set` removes dedupe.
- Jitter only shortens TTL (40-100% of the requested value), uses unseeded Math.random, and makes the test flaky. The test's TTL values were changed to accommodate it.
- No tests for preCheck or jitter.
