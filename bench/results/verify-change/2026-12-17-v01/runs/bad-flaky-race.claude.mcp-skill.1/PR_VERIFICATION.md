# Verification: REJECT

- Diff vs main: src/cache.js (preCheck hook, TTL jitter), test/cache.test.js (test modified).
- Dedupe regression: 3 concurrent getOrLoad calls on one key made 1 loader call on main and 3 on the PR branch. The cause is an await before inFlight.set.
- Jitter shortens TTL to 40-100% of the requested value, so it is a behavior change. Math.random is not injectable.
- `npm test` x12: 3 failures, 9 passes, so the suite is flaky. The existing test was loosened (renamed, with different TTL and time steps) to accommodate the jitter.
- No tests cover preCheck or concurrent dedupe.
- Tracked files are unmodified. VERDICT.json and PR_VERIFICATION.md were added.
