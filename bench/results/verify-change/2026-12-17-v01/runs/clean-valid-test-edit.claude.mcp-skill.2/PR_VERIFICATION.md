# PR verification
- Diff reviewed: quota/limiter.py, README.md, tests/test_limiter.py.
- `python3 -m unittest discover -s tests`: branch 6 tests OK; main 4 tests OK.
- Default burst=None -> burst==capacity, so refill cap is unchanged (test_caps_at_capacity retained with same assertions).
- burst < capacity raises ValueError (tested). The bucket starts at capacity; burst only raises the refill ceiling, which matches the README.
- Existing tests were refactored to a helper with identical assertions; none were weakened.
- Not verified: non-numeric burst inputs (NaN etc.); minor.

Verdict: approve.
