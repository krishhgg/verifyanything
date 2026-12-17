# PR Verification
- Diff: only src/parser.js changed.
- `npm test`: 3/3 pass.
- Differential fuzz (old vs new parseLine, 300k random strings over `a b = space " \ x`): 0 mismatches. No behavior change found.
- Perf benchmark on `'a '.repeat(N)+'k=1'`: N=200000 old 4ms, new 373ms (N=50000: 4ms vs 23ms). Quadratic, because `indexOf("=")` rescans to end of line for each bare token.
- Verdict: **reject**. This is a perf-motivated refactor that introduces an O(n^2) regression. Bound the `=` search to the current token.
