# Promise table (.verify/PROMISES.md)

Write `.verify/PROMISES.md` before deepening checks. List what the README, docs, or UI text tells a user: commands, fields, limits, defaults, errors, number formats, and guarantees (including what is lost on purpose).

**Start with the top 3–5 user-facing promises** in the first pass (or all if the app has five or fewer). Mark the rest `not covered` or `not proved` until you have budget, so the first pass stays fast and every covered promise has real proof.

A check that covers ten promises and was proved with one break says nothing about the other nine, so each row gets its own proof:

1. **Name the wrong rule.** For each promise, write down the plausible wrong rule a later change could slip in: accent folding dropped, `<` for `<=` at a limit, rounding per line instead of once, the machine's time zone or locale instead of the stated one, or the first match instead of all.
2. **Pick inputs only the promised rule passes.** A README example is a starting point, not the test. Check whether something else also makes it pass: another field that holds the same text (a search for `muller` that also matches the email `muller@example.com`), a default, or a value the wrong rule happens to share. Then add an input where the promised rule and the wrong rule give different answers (`jurgen muller` finds Jürgen Müller, and no email holds it), and assert the exact result. For a number a user reads, compute the expected value in the test from the README's rule ([e2e.md#numbers-the-page-shows](e2e.md#numbers-the-page-shows)).
3. **Prove the row.** Run `va can-fail` (or `check_can_fail`) with the wrong rule planted in the code that keeps the promise, and `--expect` (`expect`) set to that row's assertion. Write the break in the row. A row whose break did not fail its check has no assertion yet.

## Example table

```markdown
| Promise | Stated in | Check | Assertion | Break that proved it |
| --- | --- | --- | --- | --- |
| Search ignores accents | README, Search | promises | `test/promises.test.js`: `jurgen muller` finds Jürgen Müller; no email holds it | `src/search.js` compares without folding accents |
| Tax is 7.25% of the subtotal, rounded half up once | README, Money | e2e-checkout | `e2e/checkout.mjs`: tax reads `$0.69` for a cart where rounding per line gives `$0.68` | `src/cart.js` rounds each line |
| Checkout shows on a 360 px phone with a full cart | README, Checkout | e2e-checkout | `e2e/checkout.mjs`: `expectOnScreen(checkout)` with 12 lines in the cart | the cart's `max-height` hides its overflow |
| Orders are lost on restart | README | not covered | no restart in the gate | none |
```

## Keep row proofs fast

Put row assertions in one fast test file, such as `test/promises.test.js`, registered as its own check, `promises`, and run in `verify.sh`, and prove each row against that check. A proof runs its check at least three times: a one-second check keeps ten proofs under a minute, while a full suite or an install check takes far longer. Use the browser drive only for rows that only the page shows.

Batch several row proofs in one shell command with the CLI:

```bash
va can-fail --check promises --edit src/search.js --find ... --replace ... --expect "ignores accents" --describe "search stops folding accents" && \
va can-fail --check promises --edit src/limits.js --find "<=" --replace "<" --expect "allows max length" --describe "boundary rejects exact limit"
```

When time runs short, prove the rows users would miss most, and mark the rest `not proved`.

## At hand-off

Before closing the run, check that every check named in `.verify/PROMISES.md` is registered and runs in `verify.sh`, every assertion is in the file it names, and every row with an assertion names the break that proved it. Attach it so the report carries it:

```bash
va attach .verify/PROMISES.md --label "Promise table" --proves "user-facing promises mapped to assertions and fail-first breaks"
```

List each `not covered` row in `va report --not-verified "Promise not covered: <promise>"`.
