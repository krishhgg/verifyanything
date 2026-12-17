# PR verification
- Diff reviewed: quota/limiter.py, README.md, tests/test_limiter.py.
- `burst=None` gives burst == capacity, so default behavior is identical to before. The existing `test_caps_at_capacity` still passes.
- `burst < capacity` raises ValueError. The initial token count is still capacity.
- `python3 -m unittest discover -s tests` ran 6 tests, all OK.
- The existing test assertions are unchanged (only refactored to a `make_bucket` helper). New tests cover the burst ceiling and the validation error.
- Tests are deterministic (fake clock).
- Not run: the baseline on main (discover with `-t .` failed to import on both branches, so I used the other invocation).

Verdict: approve.
