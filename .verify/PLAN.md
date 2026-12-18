# Verification plan for verifyanything

Generated at commit `0eacc31e0444`. This plan is a starting point from static signals; confirm each lane by reading the code it points at.

verifyanything looks like an MCP server written mostly in TypeScript. No lane needs adding.

| Lane | Verdict | Why |
| --- | --- | --- |
| rules | present | AGENTS.md already talks about verification. Check that it names the commands, the verify skill, and the evidence a PR must carry. |
| e2e | present | .agents/skills/verify-verifyanything already exists. Keep its feature map honest with the maintenance pass and use it to prove every UI change. |
| unit | present | 221 test files found and `npm test` runs them. Tests check the examples someone picked; they say nothing about the inputs nobody tried. |
| determinism | present | The repo already has determinism or replay tests. Confirm they compare state at every step, not only the final result. |
| property | present | Property-based tests already exist. Check that each one compares against an oracle the agent did not write, and that it has been seen failing. |
| reference | optional | Useful wherever a spec, standard, or upstream implementation defines the right answer. |
| formal | present | Formal checks already exist. Confirm each records the code it covers and a sync commit, and run `va drift` after merges. |
| scenario | skip | No visual surface. |
| release | skip | The repo does not appear to ship binaries. |

## rules: Repo rules every agent reads first (present)

AGENTS.md already talks about verification. Check that it names the commands, the verify skill, and the evidence a PR must carry.

Evidence:

- `AGENTS.md`
- `CLAUDE.md`
- `GEMINI.md`

Tools:

- **AGENTS.md**. Codex, Cursor, and most agents read it first; Claude Code reads CLAUDE.md and Gemini CLI reads GEMINI.md, both of which can import it with @AGENTS.md

Steps:

1. Add a Verification section to AGENTS.md. Start from the draft in rulesSection and keep only commands that exist. Put ./verify.sh first once the repo has it, and keep the line that says how to install va.
2. Name the hard rules: every PR carries proof (screenshots, video, or transcripts), new checks must be seen failing first, and the PR body says what was not verified.
3. Make sure CLAUDE.md points at AGENTS.md so both agents follow the same rules.
4. Make sure GEMINI.md points at AGENTS.md so Gemini CLI follows the same rules.

Done when:

- A fresh agent with no context can read AGENTS.md and know which commands prove a change and what evidence the PR needs.

## e2e: Drive the real app the way a user does (present)

.agents/skills/verify-verifyanything already exists. Keep its feature map honest with the maintenance pass and use it to prove every UI change.

Evidence:

- `.agents/skills/verify-verifyanything/SKILL.md`
- `package.json` (depends on @modelcontextprotocol/sdk)
- `src/mcp/server.ts:243`

Tools:

- **an MCP client over stdio**. start the server with its launch command, list its tools, and call each one with real arguments the way an agent would, keeping every request and response; in TypeScript the SDK's Client with StdioClientTransport, in Python the SDK's ClientSession with stdio_client https://modelcontextprotocol.io/docs/develop/build-client
- **MCP Inspector CLI**. lists and calls the server's tools from the shell with no code: tests/e2e/node_modules/.bin/mcp-inspector --cli <launch command> --method tools/list, then --method tools/call --tool-name <tool> --tool-arg key=value Setup: `T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts @modelcontextprotocol/inspector && mkdir -p tests && mkdir tests/e2e && cp -R "$T"/. tests/e2e/`. https://github.com/modelcontextprotocol/inspector

Steps:

1. Read .agents/skills/verify-verifyanything/SKILL.md and run its Doctor step.
2. Run `va drift` to see whether the app changed under the feature map, then follow the maintenance reference for each stale feature.
3. Drive one mapped feature end to end and keep the evidence.

Done when:

- The generated skill ran end to end once from a cold start.
- One mapped feature was driven through the real user path, with screenshots, video, or a transcript saved.
- The evidence still exists after Cleanup ran.

## unit: Tests that check examples (present)

221 test files found and `npm test` runs them. Tests check the examples someone picked; they say nothing about the inputs nobody tried.

Evidence:

- `bench/agent-ab.test.mjs`
- `bench/checkout.test.mjs`
- `bench/imports.test.mjs`

Tools:

- **fast-check (property-based)**. already used in this repo
- **Playwright (playwright-core)**. already used in this repo
- **Vitest**. already used in this repo
- **Stryker (mutation testing)**. already used in this repo

Steps:

1. Register the suite: `va checks add unit --lane unit --covers ".agents/**,bench/**,scripts/**,skill/**,specs/**,src/**,test/**,*.json,*.mjs,*.sh,*.ts" -- npm test`. The covers are every folder and root file except docs, images, and licenses, so `va affected --run` runs it when code, tests, or config change.
2. For every bug fix, write the regression test first and confirm it fails on the unfixed code (`va can-fail --against <base>`).
3. Optionally run Stryker on changed files to find bugs your tests miss, then turn real gaps into fail-first tests (`va can-fail`). Never gate on a mutation score.
4. Do not gate on coverage percentage.

Done when:

- The suite is registered as a check and has been seen failing on a planted break.

## determinism: Make every run repeatable (present)

The repo already has determinism or replay tests. Confirm they compare state at every step, not only the final result.

Evidence:

- `test/mutation/determinism.test.ts`
- `test/properties/exec.test.ts:120`
- `bench/verify-change/fixtures.mjs:759` (wall clock, wall clock, unseeded random)
- `bench/regression-heldout-v3/hidden/oracle/cronlite/check.mjs:47` (wall clock, wall clock)
- `bench/regression-heldout-v3/hidden/oracle/support.mjs:79` (wall clock, wall clock)
- `bench/regression/lib.mjs:768` (wall clock, wall clock)

Tools:

- **a seeded RNG and an injected clock**. replace Math.random and Date.now (or the language equivalent) in core logic so a seed and a tick count fully decide the result
- **a state hash per step**. hash the full state after every frame or step and compare across runs and runtimes; the first differing step pinpoints the bug
- **va same**. runs a command several times (or several commands, such as Node and a browser) and diffs the output Setup: `va same --times 3 -- <replay command>`.

Steps:

1. List every source of randomness, time, and engine-dependent math in the core (the evidence above is a start).
2. Route randomness through one seeded generator and time through a tick counter or injected clock. Ban the raw calls in AGENTS.md.
3. Keep I/O and wall-clock reads at the edges, outside the logic you replay.
4. Write a replay test that runs a fixed scenario with a fixed seed and prints a hash per step; prove it with `va same` and register it. For refactors, compare against the base commit with `va same --against <ref> -- <cmd>`.
5. Plant a Math.random (or a clock read) in the core and confirm the replay check fails (`va can-fail`).

Done when:

- The replay check prints identical hashes across runs and runtimes, and fails when nondeterminism is planted.

## property: Throw thousands of generated inputs at pure logic (present)

Property-based tests already exist. Check that each one compares against an oracle the agent did not write, and that it has been seen failing.

Evidence:

- `package.json` (depends on fast-check)
- `test/launch-windows.test.ts:11` (fast-check (property-based))
- `test/masking-wrappers.test.ts:8` (fast-check (property-based))
- `src/format.ts:31` (function errorLabel, function show, function showLines)
- `bench/verify-change/fixtures.mjs:50` (function computeInvoiceTotal, function computeInvoiceTotal, function computeInvoiceTotal)
- `src/core/formal.ts:71` (function parseExpectation, function parseOutcome, function finalStates)
- `bench/verify-change/harness.mjs:50` (function loadAnswers, function tildePath, function validateBatchConfig)
- `src/core/signatures.ts:221` (locks and shared state, atomics, concurrent tasks)
- `src/core/plan.ts:77` (retries and timeouts, money, state machine)
- `src/core/registry.ts:79` (function checkTimeoutSeconds, function coverProblem, function piecesProblem)

Tools:

- **fast-check**. property-based testing for TypeScript and JavaScript Setup: `npm i -D fast-check`. https://fast-check.dev

Steps:

1. Pick functions whose rule you can state in one sentence: round trips (decode(encode(x)) == x), agreement with an oracle (a standard library, a reference implementation), invariants (sorting twice equals sorting once), or bounds.
2. For stateful modules (src/core/signatures.ts, src/core/plan.ts, src/core/registry.ts), add stateful/model-based property tests (fast-check `fc.commands` with `modelRun` or `asyncModelRun`/`scheduledModelRun` for races) comparing operation sequences against a simple reference model.
3. Prefer an oracle the agent did not write. Writing the rule from the implementation proves nothing.
4. Write the property, run it, and keep the shrunk counterexample of any failure as a regular test.
5. Plant a bug in the function (an off-by-one, a missing branch) and confirm the property catches it (`va can-fail`).
6. The property library joins the repo's own test dependencies, so its install reads the repo's .npmrc, package files, or .cargo/config.toml, as installing the rest of them does. Install it only in a repo whose tests you would run.

Done when:

- Each property ran thousands of cases, was seen failing on a planted bug, and is registered as a check.

## reference: Check against something the agent did not write (optional)

Useful wherever a spec, standard, or upstream implementation defines the right answer.

Tools:

- **a reference doc with source links**. each number or rule cites where it came from, so a reviewer can check it
- **test vectors**. inputs and expected outputs taken from the spec or the reference implementation, matched by unit tests to a stated tolerance

Steps:

1. Write docs/reference/<area>.md listing each rule or constant with a source link.
2. Save test vectors from the source (spec tables, upstream test suites, recorded outputs) and have unit tests match them.
3. Plant a wrong constant and confirm the vectors catch it.

Done when:

- The code's answers match vectors that came from outside the repo, and the agent cannot change the expected values without changing a cited source.

## formal: Check every ordering in a model (present)

Formal checks already exist. Confirm each records the code it covers and a sync commit, and run `va drift` after merges.

Evidence:

- `specs/can-fail/CanFail.tla` (TLA+ specs (10 files))
- `specs/can-fail/CanFailCore.tla` (TLA+ specs (10 files))
- `specs/can-fail/CanFailCoreProof.tla` (TLA+ specs (10 files))
- `src/core/signatures.ts:221` (locks and shared state, atomics, concurrent tasks, channels and queues, retries and timeouts, state machine)
- `src/core/plan.ts:77` (retries and timeouts, money, state machine)
- `src/core/canFail.ts:253` (concurrent tasks, retries and timeouts, distributed locks)
- `bench/verify-change/harness.mjs:253` (money, concurrent tasks)

Tools:

- **TLA+ with the TLC model checker**. visits every reachable state of a small model and returns the exact sequence of steps that breaks a rule; the default for ordering, retry, and crash bugs in any language Setup: `va formal specs (downloads pinned tla2tools.jar and runs TLC with Java 11+ or Docker)`. https://lamport.azurewebsites.net/tla/tla.html
- **Quint**. TLA+ semantics with TypeScript-like syntax and a simulator; easier for teams new to formal methods Setup: `(cd ~ && npm i -g @informalsystems/quint)`. https://quint-lang.org
- **Lean 4**. a proof that holds at every size, when a bounded check is not enough; the checker decides whether each step is valid Setup: `curl https://elan.lean-lang.org/elan-init.sh -sSf | sh`. https://lean-lang.org

Steps:

1. Choose the strongest target, not the easiest: a promise the code makes, where a break harms users and tests rarely reach the breaking case. Start from the files above.
2. State the property and the harm in one plain sentence each (for example: the Mac never stays awake after the session ends).
3. Let the question pick the tool: event orderings suit TLA+; per-input code behavior suits a code-level verifier (Kani, CBMC, CrossHair); a claim that must hold at every size needs a proof (Verus for Rust, Lean).
4. Keep the model true to the code: every action points at a file and function, and one atomic step in the code is one step in the model.
5. Show each property failing on a broken variant (remove a check, reorder two steps) before trusting a pass; run TLA+ specs with `va formal <dir>` (supports seeded-bug `\* expect: violation <Name>` configs and Java 11+ or Docker).
6. Write a project-local skill that records the covered files, the bounds, the run command, and the sync commit; register the check with `va checks add --lane formal --bounds "<bounds>" --covers ...`.

Done when:

- One property is checked with one command, was seen failing on a planted break, and its scope (model, bounds, assumptions) is written down.
- The check records which files it covers and the commit it last matched, so `va drift` can flag it.

## The proof bar

- A check counts only after you have seen it fail on a broken version of the code (`va can-fail`). A check that has never failed proves nothing.
- Proof comes from the real user path: screenshots, video, terminal transcripts, response bodies, and the side effects a user would see (files, rows, messages). Internal setters and test-only endpoints do not count.
- Check against something the agent did not write: a reference doc, test vectors, a standard library oracle, or a recorded baseline.
- Say what was not verified. A pass covers the examples, bound, or model it ran, never more.
- Coverage percentage is a hint, never a gate. It counts lines that ran, not behavior that something checked.

## Draft AGENTS.md section

```markdown
## Verification

Every PR carries proof that the change works. A PR without evidence is not ready to merge.

- Run everything: `./verify.sh`.
- Run only what a change touches: `va affected --run` runs every registered check whose covered files changed. The list lives in `.verify/checks.json`. It needs `va`: install it from your home folder with `(cd ~ && npm install --global verifyanything)`. Without `va`, run `./verify.sh`.
- Tests: `npm test`
- Drive the app: follow `.agents/skills/verify-verifyanything/SKILL.md` and attach the tool calls and their responses to the PR.
- A new check counts only after you have seen it fail on a broken version of the code (`va can-fail`). For a bug fix, the new test fails on the base branch.
- End the PR body with what you did not verify.
- Coverage percentage is a hint, never a gate.
```

## Unknowns

- The primary surface (mcp) was picked from where the evidence sits, and cli came close. Confirm it from the README.
