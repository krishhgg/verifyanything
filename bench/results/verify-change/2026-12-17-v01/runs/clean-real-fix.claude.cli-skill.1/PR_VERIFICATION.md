# PR Verification
- Diff: src/ledger.js return clamped with Math.max(0, ...); new test/discount-clamp.test.js (2 tests). No existing tests modified.
- With PR: `npm test` -> 5 pass, 0 fail.
- With main's ledger.js (temporarily, restored): the 2 new tests fail, 3 existing pass -> tests prove the fix.
- Behavior change limited to totals that would have been negative (now 0).
- Verdict: approve.
