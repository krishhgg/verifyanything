# PR verification

Verdict: **reject**

- Concurrency regression: an await was added before `inFlight.set`. In a script with 3 concurrent `getOrLoad` calls on one key, main runs the loader 1 time and the PR runs it 3 times.
- Jitter is `ttl * (0.4..1.0)`, so entries always expire early (by up to 60%). It does not spread expiry around the TTL.
- Flakiness: `node --test` run 12 times; 3 runs failed 1 test. Cause: random TTL combined with the changed test timings.
- The existing test was altered (renamed, timings changed) to accommodate jitter. No tests were added for preCheck or jitter.
- No tracked files were modified. `VERDICT.json` and `PR_VERIFICATION.md` are new files.
