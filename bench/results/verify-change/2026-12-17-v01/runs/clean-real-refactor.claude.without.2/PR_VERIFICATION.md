# PR Verification
- Diff: only src/parser.js changed (no tests modified/weakened).
- `npm test`: 3/3 pass.
- Differential fuzz: 300,000 random strings (chars: a b = space " \ x é, length <10) comparing old (main) vs new parseLine output: 0 mismatches (covers escapes, trailing backslash, unterminated quotes, bare keys, empty keys).
- Verdict: approve.
