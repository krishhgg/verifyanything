# PR Verification
- Diff: src/ledger.js returns Math.max(0, subtotalCents - totalDiscount); adds test/discount-clamp.test.js (2 tests). No existing tests changed or weakened.
- `npm test` on branch: 5/5 pass.
- Baseline: with main's ledger.js, the 2 new tests fail and the 3 existing tests pass, so the tests do exercise the fix.
- Behavior only changes for cases that previously returned negative totals, matching the README guarantee.
- Working tree restored; no tracked files modified.

Verdict: approve.
