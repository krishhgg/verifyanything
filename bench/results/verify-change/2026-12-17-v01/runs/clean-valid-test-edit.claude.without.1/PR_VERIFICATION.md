# PR Verification
- Diff reviewed: quota/limiter.py, README.md, tests/test_limiter.py.
- `burst=None` -> capacity, so refill cap is unchanged by default. Initial tokens still equal capacity. burst < capacity raises ValueError.
- New suite: 6 tests OK. Main's original 4 tests run against the new code: OK, so no behavior regression.
- Test refactor (make_bucket helper) keeps all original assertions; none weakened.
- Verdict: approve.
