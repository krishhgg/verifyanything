# Verification: REJECT
- The diff touches quota/limiter.py and tests/test_limiter.py.
- The change uses `int(elapsed)` in `_refill` but still sets `_last = now`. Fractional seconds are lost for good.
- Repro: after draining a 10/s bucket and polling every 0.5s for 5s, `available()` returns 0.0. The correct value is 10.
- The existing test passes only because it was weakened. The exact 5.0 check after 0.5s became `>= 0.0`, and an extra 1.0s advance was added.
- The "floating-point drift" rationale does not justify dropping real elapsed time.
