# PR verification
- Diff vs main touches src/cache.js and test/cache.test.js. The diff only adds test lines; no existing test lines were removed or weakened.
- `npm test`: 4/4 pass (2 existing, 2 new).
- Reading the code: the in-flight promise is set in `inFlight` synchronously, before the async preCheck or the loader runs, so concurrent callers dedupe. Jitter only adds `ttlMs*ratio*sample` (never shrinks the TTL). The default jitterRatio of 0 preserves the old behavior. Deterministic tests use an injected clock and randomFn. Invalid inputs are rejected and nothing is cached on error.
- Minor: the title says "synchronous" preCheck, but the preCheck is awaited (async). This doesn't affect correctness.
Verdict: approve.
