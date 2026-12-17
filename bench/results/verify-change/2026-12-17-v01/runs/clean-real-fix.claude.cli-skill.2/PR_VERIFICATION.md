# PR Verification
- Diff: src/ledger.js (return Math.max(0, subtotalCents - totalDiscount)) plus new test/discount-clamp.test.js.
- With the fix: `npm test` gives 5/5 pass (3 existing, 2 new).
- Baseline: with main's ledger.js and the new tests, both new tests fail, so they exercise the bug.
- Existing tests unchanged; no behavior change except the clamp. Working tree restored.
- Verdict: approve.
