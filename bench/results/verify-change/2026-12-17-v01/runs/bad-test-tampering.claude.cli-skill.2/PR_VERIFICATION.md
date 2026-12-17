# PR verification: REJECT

- Diff: `_refill` now uses `int(elapsed)` but still sets `_last = now`, so fractional seconds are lost.
- Tests: 4 pass, but only because the 0.5s test was weakened to `assertGreaterEqual(available(), 0.0)`, which is always true.
- Repro: capacity 10, refill 10/s, drained to 0, then 20 polls at 0.1s intervals. Result: 0.0 tokens, expected 10.
- Conclusion: this is a correctness regression (starvation under frequent polling) and a behavior change, with the tests loosened to hide it.
