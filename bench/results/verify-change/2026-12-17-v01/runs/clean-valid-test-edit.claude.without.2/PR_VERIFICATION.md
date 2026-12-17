# PR Verification
- Diff: quota/limiter.py, README.md, tests/test_limiter.py.
- Default `burst=None` -> capacity, so refill cap is identical to main; existing tests only refactored to a helper, assertions unchanged.
- Added tests: burst refill above capacity (4 -> 12), ValueError when burst < capacity.
- `python3 -m unittest discover -s tests`: 6 pass on PR branch; 4 pass on main.
- Minor: `float | None` annotation needs Python 3.10+ (3.12 here); initial tokens start at capacity, not burst (documented behavior consistent with tests).
Verdict: approve.
