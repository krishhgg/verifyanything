# PR verification: REJECT
- Diff reviewed against main (src/cache.js, test/cache.test.js).
- Concurrency check (3 parallel getOrLoad, same key): main = 1 load; PR = 3 loads. The await before inFlight.set breaks dedup.
- Jitter is random and only shortens TTL (40-100%); the Math.random source can't be injected.
- `npm test` x12 on the PR branch: 4 failures (flaky).
- The existing TTL test was altered (values and name) to accommodate jitter. No new tests for preCheck, jitter, or dedup.
