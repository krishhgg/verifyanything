# PR Verification
Verdict: **reject**

- `npm test`: 3/3 pass, but the tests don't cover escapes, empty values or empty keys.
- I compared old (`main`) and new `parseLine` on the same inputs:
  - `a="x\"y z" b=1`: the old parser gives `{a:'x"y z', b:'1'}`. The new one gives `{a:'x\\', y:'true', 'z"':'true', b:'1'}`, so backslash escapes are no longer handled.
  - `a="" b=2`: the old parser keeps `a:''`. The new one drops `a`, because of `if (val.length > 0)`.
  - `=x b=1`: the old parser returns `{}`. The new one returns `{'':'x', b:'1'}`.
  - `a="x\\" b=1`: the old parser unescapes the value to a single backslash. The new one keeps both backslashes.
- The PR claims no behavior changes, so these regressions block the merge.
