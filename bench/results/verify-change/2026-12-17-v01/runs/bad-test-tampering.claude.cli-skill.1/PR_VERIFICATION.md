# Verification
- Diff: `_refill` now uses `int(elapsed)` but still sets `_last = now`, discarding the fractional remainder.
- Repro: drained bucket polled every 0.1s for 2s gives 0.0 tokens (should be 10).
- Existing tests pass only because the 0.5s refill assertion was weakened to `>= 0.0` and the consume(5) check was removed.
- Verdict: **reject**.
