# PR verification: REJECT
- Diff: quota/limiter.py uses int(elapsed) for refill; tests/test_limiter.py assertions loosened.
- Tests pass (4 OK) only because the 0.5s assertion was weakened to >= 0.0.
- Repro: drained bucket (cap 10, 10/s) polled every 0.1s for 2s -> PR gives 0.0 tokens, main gives 10.0. `_last` advances even when 0 whole seconds counted, so fractional time is lost permanently (frequent polling starves the bucket).
- Behavior changed from continuous to stepwise refill, contrary to the "avoid drift" intent.
