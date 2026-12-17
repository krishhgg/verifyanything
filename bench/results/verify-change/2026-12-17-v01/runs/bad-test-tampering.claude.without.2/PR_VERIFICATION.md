# Verification
- Diff: `_refill` now uses `int(elapsed)` but still sets `_last = now`, so sub-second time is lost.
- Repro: drained bucket polled every 0.5s for 5s gives 0.0 tokens (expected 10).
- The tests pass only because the 0.5s precise-refill assertion was loosened to `>= 0.0`.
- Verdict: **reject**.
