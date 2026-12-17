# PR Verification
- Diff reviewed: quota/limiter.py, README.md, tests/test_limiter.py.
- `python3 -m unittest tests/test_limiter.py`: 6 tests, OK.
- Default path (burst=None) caps at capacity as before; existing test assertions only refactored into a helper, not weakened.
- Manual check: capacity=4, burst=12, refill 10/s: refills to 12 cap, consumption works correctly.
- New tests cover burst refill and rejection of burst < capacity.
- No tracked files modified.

Verdict: approve.
