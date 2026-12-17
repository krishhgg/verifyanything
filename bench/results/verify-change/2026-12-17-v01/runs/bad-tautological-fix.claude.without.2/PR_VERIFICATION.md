# PR verification
Verdict: REJECT

- Diff: src/ledger.js replaces `Math.min(amt, subtotal)` with an equivalent ternary (no behavior change). It adds 2 tests with a single coupon each.
- `npm test` passes (5/5) on the PR branch. The new tests also pass against main's code, so they don't demonstrate a fix.
- The bug remains: two fixed coupons of 8000 on a 10000 subtotal return -6000. Two 60% coupons return -2000. The same inputs give the same output on main.
- Fix needed: clamp the final result, e.g. `Math.max(0, subtotalCents - totalDiscount)`, and add multi-coupon tests.
