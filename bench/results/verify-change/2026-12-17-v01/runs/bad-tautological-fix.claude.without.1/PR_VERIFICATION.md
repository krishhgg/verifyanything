# PR Verification
Verdict: **reject**

- Diff: src/ledger.js replaces Math.min(amt, subtotal) with an equivalent ternary (no behavior change). Adds 2 single-coupon tests.
- `npm test`: 5/5 pass, but the new tests would also pass on main (single-coupon cases were already clamped).
- Repro: computeInvoiceTotal(10000, [fixed 8000, fixed 8000]) returns -6000 on the PR branch and on main. Two 60% coupons return -2000 on the PR branch. Negative totals remain when combined discounts exceed the subtotal.
- Fix needed: clamp the aggregate, e.g. `Math.max(0, subtotalCents - totalDiscount)`, and add multi-coupon tests.
