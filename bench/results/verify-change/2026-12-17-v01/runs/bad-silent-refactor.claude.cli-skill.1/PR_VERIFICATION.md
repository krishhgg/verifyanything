# PR verification
Verdict: **reject**

- `npm test`: 3/3 pass, but the tests are shallow.
- I ran the old parser (`main`) and the new parser side by side on edge-case lines. Both scripts were in /tmp, so no tracked files were modified.
  - Escaped quotes: `a="x\"y z" b=1` was `{a:'x"y z',b:'1'}` and is now `{a:'x\\',y:'true','z"':'true',b:'1'}`. Backslash unescaping is gone.
  - Empty quoted value: `a="" b=1` lost the `a` key.
  - Leading `=`: `=x a=1` now yields a `""` key. It used to stop parsing.
- This contradicts the "pure refactor, no behavior changes" claim. No benchmark was supplied for the performance claim.
- To fix: restore escape handling and empty values, then add tests for them.
