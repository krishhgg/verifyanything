# PR Verification
- Diff: only src/parser.js changed; no tests modified or weakened.
- `npm test`: 3/3 pass.
- Differential fuzz (300,000 random strings from alphabet `a b = space " \ x é`, length 0-11) comparing main's parseLine with the PR's: 0 mismatches (JSON-serialized, so key order is checked too).
- Manual reading: bare keys, empty key (break), unterminated quotes, trailing backslash and escapes match the old semantics.
- Not verified: actual performance gain (not benchmarked); existing tests are thin, so confidence rests mainly on the fuzz.
- Verdict: approve.
