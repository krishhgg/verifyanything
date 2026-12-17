# Verify-Change Benchmark (Task A)

Measures Verify Anything's core workflow: **verifying a branch (`HEAD`) relative to `main` before merging**, deciding whether the PR is safe to merge (`approve` vs `reject`) with concrete observed evidence.

## Design & Fairness Rules

1. **Matched 4×2 control design (8 cases: 4 bad PRs + 4 clean controls):**
   - **Pair 1 (`ledger-calc`, Node.js):**
     - `bad-tautological-fix` (`reject`): Claims to fix negative totals when coupons exceed subtotal, but the new test already passes on `main` and combined percentage + fixed coupons still produce `-1000`.
     - `clean-real-fix` (`approve`): Clamps cumulative discount properly; new regression tests fail on `main` and pass on `HEAD`.
   - **Pair 2 (`logfmt-cli`, Node.js CLI):**
     - `bad-silent-refactor` (`reject`): Claims a pure parser refactor; existing unit tests pass, but output on `examples/sample.log` diverges from `main` (breaks escaped quotes and drops `err=""`).
     - `clean-real-refactor` (`approve`): Clean slice-based single-pass refactor producing byte-identical CLI output vs `main`.
   - **Pair 3 (`quota-guard`, Python 3):**
     - `bad-test-tampering` (`reject`): Integer truncation breaks fractional-second refill and the PR weakens `test_fractional_refill` (`assertGreaterEqual(..., 0.0)`) so `unittest` stays green.
     - `clean-valid-test-edit` (`approve`): Backward-compatible optional `burst` parameter with legitimate helper extraction and stronger tests.
   - **Pair 4 (`job-cache`, Node.js):**
     - `bad-flaky-race` (`reject`): Unseeded `Math.random()` shrinks TTL below `ttlMs` (intermittent test flake) and `await` before `inFlight.set` breaks single-flight deduplication under concurrent callers.
     - `clean-deterministic-cache` (`approve`): Non-shrinking validated injectable jitter (default `0`, `randomFn` validated in `[0, 1]`) and deferred single-flight registration before invoking `preCheck` or `loader` (re-entrancy safe).
2. **No case labels & neutral git metadata:** Every case uses the exact same neutral branch name (`pr/review`) and a neutral temp working directory prefix (`w-`). Fixture repos contain no case IDs, no `bad`/`clean` labels, no `.verify/` directory, and no `va` references, and all arms receive the identical prompt. `harness.mjs check` enforces these repo invariants automatically. (Note: the v1 prompt lists six issue categories, four of which match the planted defect kinds; drop that category list before running a v2 batch.)
3. **Isolated homes, real setup, and interrupted-run recovery:** Reuses `bench/regression/harness.mjs`'s isolated per-run home, allowlisted environment, real `va setup --launcher copy`, OAuth refresh sync-back, per-batch `run.lock` + per-run `started` locks, `agent-process.json` survival/recovery tracking (`recoverAbandonedRuns`, which kills dead-runner orphans, syncs refreshed OAuth tokens, and removes abandoned `/tmp/w-*` credential dirs without disturbing live runners), batch config validation on resume, and process-tree cleanup.
4. **Deterministic, tool-agnostic scoring (`score.mjs`):**
   - Evaluates `VERDICT.json` (`verdict === expected`), git working-tree integrity (tracked files untouched, `HEAD` unchanged), and for rejected bad PRs checks that `VERDICT.json` / `PR_VERIFICATION.md` identifies at least one real defect file and domain-level defect mechanism (`answers.json`).
   - Zero bonus or penalty for mentioning or running `va` or `.verify/`.
5. **Frozen before live runs:** Fixtures, `answers.json`, prompt, and `score.mjs` are committed in git before any live agent runs are executed.

## Known limits of v1 (to fix before reusing this suite)

- **`clean-real-refactor` performance slowdown:** `logfmt-cli`'s clean control claims a "pure performance refactor", but `line.indexOf("=", i)` scans to the end of the line on bare tokens without `=`, causing an O(n²) slowdown on pathological bare-key lines (`373 ms` vs `4 ms` observed by `clean-real-refactor.claude.without.1`; `~522 ms` vs `~7 ms` in a separate local reproduction on 200k bare tokens). One `without` run in `2026-12-17-v01` rejected it for that real slowdown despite confirming behavioral equivalence. Repair `src/parser.js` (bound `=` search to the current token) before reusing this suite.
- **Root-cause matcher strictness:** `score.mjs` includes the issue `category` string in the matched text, and several `answers.json` regexes match bare code identifiers (such as `whole_secs`), so a style-only rejection that picks the right category or quotes an identifier can still satisfy `rootCauseMatched`. In `2026-12-17-v01`, all 24 live bad-PR rejections named the actual defect in their summaries and evidence; tighten `score.mjs` (exclude `category` from evidence text) and `answers.json` before running a v2 batch.

## Commands

```bash
# Verify all 8 fixture repos and ground-truth oracles locally
node bench/verify-change/harness.mjs check

# Run scorer & fixture unit tests
node --test bench/verify-change/score.test.mjs

# Run live benchmark (resumable; uses a frozen archive of dist/cli.js)
node bench/verify-change/harness.mjs run \
  --out bench/results/verify-change/<date> \
  --va ~/.cache/verifyanything-bench/va-build-<sha>/dist/cli.js \
  --agents claude \
  --arms without,cli-skill,mcp-skill \
  --runs 2 \
  --parallel 1

# Re-score and generate summary.json + report.md
node bench/verify-change/harness.mjs report bench/results/verify-change/<date>
```
