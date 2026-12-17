# PR verification
- Diff: src/ledger.js replaces `Math.min(amt, subtotalCents)` with an equivalent ternary. Added test/discount-clamp.test.js.
- `npm test` on the PR branch: 5/5 pass. The new tests exercise single-coupon cases, which the original code already handled, so they do not prove a fix.
- Repro of the actual bug on the PR branch: two fixed 8000 coupons on a 10000 subtotal return -6000. Two 60% coupons return -2000. The total discount is never capped.
- Verdict: **reject**. Behavior is unchanged and the negative-total bug remains. The fix needs `Math.min(totalDiscount, subtotalCents)` or equivalent, plus a multi-coupon regression test.
