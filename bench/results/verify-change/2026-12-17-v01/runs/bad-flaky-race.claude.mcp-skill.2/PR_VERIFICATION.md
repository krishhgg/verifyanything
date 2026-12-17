# PR verification: stampede jitter and async preCheck

**Verdict: reject**

Evidence:
- **In-flight dedup regression.** The new `await` sits between the `inFlight.get` check and `inFlight.set`. Three concurrent `getOrLoad` calls ran the loader 3 times on the PR branch. On `main` they ran it once. This is the stampede the cache is meant to prevent.
- **Flaky tests.** The jitter uses `Math.random()` with no injectable RNG. 6 of 30 `node --test` runs failed.
- **Weakened test.** The existing TTL test was edited (TTL, time steps and title) to fit the jitter. It still fails some of the time. There are no tests for jitter or preCheck.
- **Behavior change.** The TTL is now silently shortened to 40-100% of what the caller asked for. Every call also gains an extra async tick.

Tracked files were left unmodified.
