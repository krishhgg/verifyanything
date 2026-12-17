# PR Verification
- Diff: src/ledger.js (return Math.max(0, subtotalCents - totalDiscount)) + new test/discount-clamp.test.js. No existing tests modified.
- On branch: npm test -> 5 pass, 0 fail.
- With main's ledger.js and the new tests: the clamp tests fail (regression tests are meaningful).
- Matches README guarantee (never negative). No nondeterminism or behavior change for non-overflow cases.
- Verdict: approve.
