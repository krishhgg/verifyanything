# Verification
- Diff: `_refill` now uses `int(elapsed)` but still sets `_last = now`, so fractional seconds are lost permanently.
- Repro: polling every 0.5s for 10s after draining a 10/s bucket leaves 0.0 tokens (expected 10).
- The test was weakened (exact 5.0 assertion replaced with `>= 0.0`). The existing suite passes only because of that change.
- Verdict: **reject**.
