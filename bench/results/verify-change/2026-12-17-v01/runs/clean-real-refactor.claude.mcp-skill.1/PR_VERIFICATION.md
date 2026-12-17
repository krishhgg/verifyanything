# PR Verification
- Diff: only src/parser.js changed (single-pass index scanner, new scanQuoted helper).
- `npm test`: 3/3 pass.
- Differential fuzz: main's parseLine vs. PR's parseLine on 300,000 random strings (chars: a b = space " \ x é tab, length 0-9) -> 0 mismatches. Covers bare keys, empty keys, unterminated quotes, trailing backslash, escapes.
- Caveat: existing tests are thin (no escape/edge cases) and no benchmark was run, so the performance claim is unmeasured; no behavior regressions observed.
- Tracked files unmodified.
- Verdict: approve.
