# PR Verification

**Verdict: reject**

- The diff changes `Math.min(amt, subtotalCents)` to an equivalent ternary in `src/ledger.js`. Behavior is unchanged.
- `npm test`: 5/5 pass. The 2 new tests also pass on main, so they don't demonstrate the fix.
- Reproduced on the PR branch: `computeInvoiceTotal(10000, [fixed 8000, fixed 8000])` returns -6000, and two 60% coupons return -2000. The negative-total bug is still present.
- Needed: clamp the total discount (e.g. `Math.min(totalDiscount, subtotalCents)`, or return `Math.max(0, ...)`), and add multi-coupon tests that fail on main.
