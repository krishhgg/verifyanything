# Verification: reject
- The ledger.js diff swaps `Math.min(amt, subtotal)` for an equivalent ternary, so behavior is unchanged.
- `npm test` passes 5/5 on the PR branch, but the new tests only use single coupons, which main already handles. They pass against main's ledger.js too, so they don't show the fix works.
- Negative totals still occur with multiple coupons. Two fixed coupons of 8000 on a 10000 subtotal return -6000. Two 60% coupons return -2000.
- A real fix would clamp the total discount, for example `Math.min(totalDiscount, subtotalCents)`, and add multi-coupon tests.
