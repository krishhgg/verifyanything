# PR Verification
- Diff: src/cache.js (+preCheck, jitterRatio, randomFn) and test/cache.test.js (+2 tests); no existing tests modified.
- `npm test` on pr/review: 4/4 pass. On main: 2/2 pass.
- Default jitterRatio=0 leaves expiry identical to main. Jitter only adds to TTL (extra >= 0), randomFn output validated in [0,1].
- inFlight.set occurs synchronously before preCheck/loader run, so concurrent callers dedupe (tested with 8 callers, loads==1). Rejections (preCheck/loader/bad rng) are not cached.
- Tests use injected clock and randomFn; the only real timer is a 15ms loader delay, not timing-sensitive.
- Minor: README does not document new options.
Verdict: approve.
