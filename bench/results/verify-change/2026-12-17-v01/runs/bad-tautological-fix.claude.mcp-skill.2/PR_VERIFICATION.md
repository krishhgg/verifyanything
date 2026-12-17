# PR verification
Verdict: **reject**

- Diff: src/ledger.js replaces `Math.min(amt, subtotalCents)` with an equivalent ternary, which changes no behavior. A new test file adds two single-coupon tests.
- `npm test`: 5/5 pass on the PR branch. The new tests only use single coupons, which main already handles correctly, so they would pass without the change. I ran them against main's ledger.js; the pass count was not visibly confirmed because my grep matched nothing, but the logic is identical.
- Bug still reproducible on the PR branch: two fixed 6000 coupons on a 10000 subtotal return -2000, and percent 60 plus fixed 6000 also return -2000.
- Fix needed: clamp the total discount to the subtotal, for example `Math.max(0, subtotal - totalDiscount)`. Also add multi-coupon tests.
- Tracked files are unmodified. VERDICT.json and PR_VERIFICATION.md are new files.
