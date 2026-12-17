# PR verification
- Diff reviewed: quota/limiter.py, README.md, tests/test_limiter.py.
- The refill cap changes from `capacity` to `burst`. `burst` defaults to `capacity`, so default behavior is unchanged. A burst below capacity raises ValueError.
- `python3 -m unittest discover -s tests` passes 6/6 on the PR. The main-branch tests (4) also pass against the PR code.
- The refactor of the existing tests into a `make_bucket` helper keeps the same assertions. No tests were weakened.
- New tests cover refill above capacity up to burst, and rejection of burst < capacity.
- Minor note: NaN burst is not validated. NaN capacity is already unvalidated, so this is consistent and not blocking.
- Verdict: approve.
