# PR Verification
- Diff: src/ledger.js (return clamped with Math.max(0, ...)), plus new test/discount-clamp.test.js. No existing tests were modified or weakened.
- PR branch: `npm test` gives 5 pass, 0 fail.
- Baseline (main's ledger.js with the new tests): 2 fail, 3 pass. The new tests catch the bug.
- Behavior change is limited to totals that were negative, which now return 0. Valid cases are unaffected.
- Temporary edits were restored; no tracked files are modified.

Verdict: approve.
