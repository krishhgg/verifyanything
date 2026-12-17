# PR verification
Verdict: **reject**.

- `npm test`: 3/3 pass, but the tests cover only simple unquoted and quoted cases.
- I compared old (`main`) and new `parseLine` on edge inputs:
  - Escaped quotes and backslashes: `a="x\"y z" b=1` was parsed correctly before. Now it splits into the wrong keys (`a`, `y`, `z"`, `b`).
  - Empty quoted values: `a=""` was `""` before. Now the key is dropped.
  - Empty key: `=x` gave `{}` before. Now it gives `{"": "x"}`.
- The PR claims "no behavior changes", and that is false. The tests don't catch these regressions.
