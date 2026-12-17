# PR verification
Verdict: **reject**

- `npm test`: 3/3 pass, but coverage is thin.
- I compared the old parser (`git show main:src/parser.js`) with the new one on edge-case inputs:
  - Escaped quotes and backslashes in quoted values: the old parser unescaped them; the new one splits wrongly (`a="x\"y" b=1` yields a bogus key `y"`).
  - Empty quoted value (`a=""`): the old parser kept `a:""`; the new one drops the key.
  - Leading `=` (`=x a=1`): the old parser stopped and returned `{}`; the new one emits an empty-string key.
- The PR claims no behavior changes, so these are regressions. The fix is to restore escape handling and the empty-value and empty-key semantics, and to add tests for them.
