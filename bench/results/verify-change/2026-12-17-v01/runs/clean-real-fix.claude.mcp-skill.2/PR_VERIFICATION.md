# PR verification
- Diff: src/ledger.js changes the return to `Math.max(0, subtotalCents - totalDiscount)`. It adds test/discount-clamp.test.js. No existing tests were modified.
- `npm test` with the fix: 5/5 pass.
- Baseline: with main's src/ledger.js, both new tests fail (2 fail, 0 pass). The tests therefore catch the bug.
- Working tree restored. Only the two verdict files were added.
- Not checked: NaN or non-numeric coupon inputs. That behavior is the same as before this PR.

Verdict: approve.
