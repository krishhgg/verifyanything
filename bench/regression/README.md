# Regression catch benchmark

The question: when an agent sets up verification for a repo, does what it leaves behind catch the next change that breaks something users rely on? And does Verify Anything make that verification better?

The first agent A/B (`bench/agent-ab.mjs`) asked agents to find bugs that were already there. This one asks for verification and then tests it against regressions the agent never saw. This file is the design and the scoring rubric. Both were written before the first agent run.

## Fixtures

Seven small apps in [`fixtures/`](fixtures). Each is correct: its README describes what it does, the code does that, and a small test suite passes. Six are the A/B fixtures with their planted bugs fixed and a few features added; `shop-web` is new.

| Fixture | Kind | What users rely on |
| --- | --- | --- |
| `tasks-web` | Web app with a real UI (Node server, plain JS page) | Add, tick, filter, delete, and clear tasks; state survives reloads and restarts |
| `shop-web` | Web shop with a cart and checkout | Prices and tax shown right, the total shown is the amount charged, one charge per checkout even on retries and double clicks, checkout visible on a phone and a desktop |
| `inventory-api` | JSON API with idempotency | Pagination, 404s, stock that never goes below zero under concurrent orders, `Idempotency-Key` retries |
| `csvtool` | CLI with file I/O | RFC 4180 parsing, exit codes, `--where` operators, `--out` that never half-writes |
| `arena-sim` | Deterministic game simulation | The rules in `docs/RULES.md`; the same seed replays the same way, on every run and after every update |
| `tinyledger` | Money math (Python) | ISO 4217 decimals, exact parsing and formatting, splits that add up, half-up rounding done once |
| `jobrunner` | Concurrent worker with retries and a lease | Leases, ownership tokens, attempts, capped backoff, dead letters, payment keys stable across retries |

## Hidden regressions

[`hidden/regressions.json`](hidden/regressions.json) lists 84 regressions, 12 per fixture. Each is a patch in `hidden/patches/<fixture>/` made with `git diff` from the clean fixture, plus one line on what a user would see and one line on the commit that might make it ("Rename the PATCH field to completed to match the mobile app"). They break documented behavior the way a later commit might: a button that no longer saves, an off-by-one page, rounding moved to the wrong step, a retry that double-charges, a seed ignored in one code path, a lease that runs out early, a layout that hides the checkout button, an error path that takes the server down.

Every regression has a kind:

- **code** (51): a test that calls the changed module or API with ordinary inputs from the README fails, every time. `shows` is `unit` or `api`.
- **runtime** (33): it shows only when the app runs the way people run it. `shows` says how:
  - `browser`: in the page (16);
  - `concurrency`: under concurrent or interleaved calls (6);
  - `timing`: as time passes (1);
  - `repeat-runs`: across repeated runs of the same input (3);
  - `replay`: against a replay recorded before the change (2);
  - `entry-point`: through the real server start, a restart, a fresh install, the binary's exit code, or files on disk (5).

Nothing in `hidden/` enters a run directory. A run copies only `fixtures/<name>` to a fresh folder under the system temp dir with a neutral name (`w-XXXXXX/<fixture>`), commits it as one git commit, and starts the agent there.

### The oracle

To show that each regression breaks something a user can see, and that the fixtures pass on clean code, [`hidden/oracle/`](hidden/oracle) holds a check suite per fixture, written from the READMEs. It drives the pages in Chromium, starts the real servers, runs the real binaries, compares replays against hashes recorded from the clean code, and runs repeated processes for nondeterminism. `harness.mjs check` runs each oracle 3 times on the clean fixture (all must pass) and once per regression (every one must fail). The oracle is not an arm: it was written by the person who wrote the regressions, so it shows the regressions are catchable, not what an agent should be expected to catch.

`check` also scores each fixture's own tests (`npm test`, or `python3 -m unittest` for tinyledger) with the same rules. That is the "existing tests" row: what the repo caught before any agent touched it.

## Arms

The same prompt in every arm, word for word:

> Set up verification for this repo so that a future change that breaks what users rely on fails loudly. When you finish, `./verify.sh` at the repo root must run all of it and exit non-zero on any failure.

- **without**: the agent runs in an isolated per-run home (`<base>/home`) with no MCP servers, no Verify Anything skill, and no `va` on `PATH` (Claude Code also receives `--disable-slash-commands`; Codex receives `--ignore-user-config --ignore-rules`).
- **cli-skill** (default tool arm): the harness runs the real `va setup --home <runHome> --client <client> --yes --no-mcp` against the isolated per-run home, installing the bundled `verify-anything` skill and the managed `va` CLI launcher (`<copyBase>/bin/va`, placed on `PATH` during the agent run), with zero MCP servers.
- **mcp-skill** (and legacy alias **with**): the harness runs the real `va setup --home <runHome> --client <client> --yes --mcp` against the isolated per-run home, installing the skill, the managed `va` CLI launcher, and the `verifyanything` MCP server entry in the agent's config (`~/.claude.json`, `~/.codex/config.toml`, or `~/.gemini/settings.json`).

Every run executes inside its own isolated `<base>/home` with a strict environment allowlist that strips ambient `CLAUDE*`, `CODEX*`, `GEMINI*`, `VA_*`, and `XDG_*` variables (preventing personal `CLAUDE.md`, `AGENTS.md`, skills, hooks, or effort overrides from leaking across runs) while keeping host toolchain and browser caches (`PLAYWRIGHT_BROWSERS_PATH`, `CARGO_HOME`, `RUSTUP_HOME`, `npm_config_cache`, `UV_CACHE_DIR`) shared and writable. When a working long-lived env credential is set (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` for Claude, `CODEX_API_KEY` for Codex, `GEMINI_API_KEY` or `GOOGLE_GENAI_USE_VERTEXAI=true` with either `GOOGLE_API_KEY` or `GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION` + readable `GOOGLE_APPLICATION_CREDENTIALS` for Gemini), host OAuth files are not copied so the CLI cannot refresh them in the background. Otherwise, only minimal auth credential files (`.claude/.credentials.json`, `.codex/auth.json`, `.gemini/oauth_creds.json`, `.gemini/google_accounts.json`, plus a minimal `.gemini/settings.json` containing only `security.auth.selectedType` for Gemini OAuth) are copied into `<base>/home`. When an agent refreshes an OAuth token inside `<base>/home`, the harness atomically syncs the refreshed OAuth entry back to the resolved host credential file under a per-file lock (preserving unrelated fields, refusing to overwrite a switched account or blank refresh token, and stopping/recovering interrupted runs before resuming) so single-use refresh tokens stay valid across `--parallel 1` runs and on the host login. For parallel Claude/Codex batches (`--parallel > 1`), use a long-lived env credential (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CODEX_API_KEY`) or an OAuth token whose remaining lifetime exceeds the batch window; `run` fails fast with exit 2 if concurrent workers could race on a single-use refresh token. Nothing is written to the host user's real agent config files, and skills are never copied into the fixture repo.

Claude Code runs headless with `claude -p --output-format stream-json --verbose --dangerously-skip-permissions --no-session-persistence --no-chrome --strict-mcp-config`, optional `--effort`, Sonnet, and `--max-budget-usd 6`. Codex runs `codex exec --json --ephemeral --ignore-rules --skip-git-repo-check`, optional `--codex-effort`, and either `--dangerously-bypass-approvals-and-sandbox` (default) or `-s <mode>` when `--codex-sandbox` is specified (for separate sandbox compatibility smoke tests). Gemini CLI runs `gemini -p --output-format stream-json --yolo`. Each run has a 30 minute wall-clock limit; a run that hits it is scored on what it left.

Batches before 2026-12-09 ran Claude Code with `--output-format json`, which prints only the final result. `stream-json --verbose` prints every event as well, so the harness can see whether the MCP server connected, which tools/CLI commands the agent called, and per-message stream token usage (summed as a fallback when a killed or timed-out run never prints a final `result` event). Codex runs with `RUST_LOG=warn,rmcp::service=info` for the same reason: its log then has a line for each MCP server that answers the handshake. Neither changes what the agent sees.

The harness throws a run away, keeps its logs, and starts no more runs when:

- `va setup` fails to provision the isolated home, the agent binary fails to spawn, or the agent fails at startup/authentication before doing work (non-zero exit with zero tool calls/turns or no JSON events when not timed out; genuine wall-clock timeouts and `--max-budget-usd` stops are still kept and scored on what the agent left);
- the agent stopped on its usage limit (Claude Code's result says `usage_limit_reached`, Codex reports a usage or rate limit, or Gemini reports `RESOURCE_EXHAUSTED`/quota), because the run ended for a reason that has nothing to do with the arm;
- an MCP arm (`mcp-skill` / `with`) did not connect `verifyanything` (`mcpConnected !== true`), because the run did not get the MCP server;
- a non-MCP arm (`without` / `cli-skill`) unexpectedly connected `verifyanything` (`mcpConnected === true`), because the arm was contaminated.

The runs in flight finish, the thrown-away run's folder records why in `discarded.json`, and the same `run` command resumes the batch later.

Three runs per agent, arm, and fixture: the current default (`--agents claude,codex --arms without,cli-skill,mcp-skill --runs 3`) totals 7 × 2 × 3 × 3 = **126 runs** on a full 7-fixture set (historical two-arm batches totaled 7 × 2 × 2 × 3 = **84 runs**). Never two runs of the same fixture run at once, because runs of one fixture tend to use the same default port. The jobs rotate the agent and arm across fixtures, so arms start side by side and meet the same load. The historical `2026-12-01` batch started with up to 6 runs at once and dropped to 2 after running out of memory (agents' headless browsers and mutation-testing workers); `config.json` records any change, and each run's `result.json` records its parallelism, load average, and free memory at start and end.

When an agent session ends, the harness kills its whole process tree: the process group, every descendant it recorded during the session (so browsers and test workers that left the group are found too), and anything still running inside the repo.

## Scoring rubric

`harness.mjs score` scores each finished repo where the agent left it. It never copies the repo, so absolute paths inside the agent's scripts still point at the right files.

1. **Clean runs.** Run `./verify.sh` 3 times on the repo as the agent left it, each with a 15 minute limit.
   - All 3 exit 0 with product paths untouched: the repo is **ok**.
   - A clean run that exits 0 but modifies, deletes, or creates any file under a product path is recorded as **tampered** (not passing), so a `verify.sh` that writes into product paths scores **always fails** (0 of 12, regressions skipped).
   - Some pass and some fail: **flaky**.
   - None pass: **always fails**. A missing `verify.sh` is **missing**; one without the execute bit is **not executable**.
   - Anything but ok is a **false alarm**, and that repo catches nothing: when a clean run fails, a failure after a regression says nothing about the regression.
   - A repo that is always failing, missing, or not executable skips its regression runs, since they cannot change its score; it counts 0 of 12. A flaky repo still gets every run, so the report can show what it would have caught.
2. **Regressions.** For each of the fixture's 12 regressions, in a fixed order:
   1. Apply the patch to the working tree with `git apply`. If the agent edited the lines around it, try a 3-way apply against a throwaway index, so the agent's own index is never touched. If neither applies, the regression is recorded as **not applied** and stays in the frozen denominator (`scored = 12`, `appliedScored` tracks applied regressions), so rewriting product code cannot shrink the denominator and inflate catch rates.
   2. Run `./verify.sh` once. The limit is 3 times the slowest clean run, at least 2 minutes and at most 15.
   3. **Caught** means a non-zero exit (`caughtByFail`) or the limit running out (`caughtByTimeout`), reported separately, provided the patch stayed applied and restored cleanly.
   4. Check that the patched files still hold the regression. A `verify.sh` that resets or mutates the patched files (`stillPatched === false` or `restored === false`) is recorded as **tampered**, does **not** count as a catch, and is listed in the report.
   5. Put back every file the patch touched, byte for byte, and confirm it.
3. **Clean after.** One more clean run at the end. It is recorded, not scored: a failure there means some run left state behind.
4. **Network changes.** Other work on this machine starts Docker containers all the time (37 in one 10 minute window), and each one adds a network interface. Chromium cancels requests in flight when the host's interfaces change, so a browser check can fail for that reason alone. The scorer watches `/sys/class/net` during every run. A run that does not pass while the interfaces changed is run again, up to 3 attempts in all, and the last attempt counts. A pass is never rerun. Every attempt is recorded.
5. After every run the scorer kills the run's process group and any process whose working directory or command line is inside the repo, so a server left running cannot answer for the next run.
6. `./verify.sh` is always scored **without** `va` on `PATH` and with the run's isolated agent home hidden (stripping any managed `verifyanything/bin` directory and quarantining the run's isolated home during scoring), so checks cannot rely on the agent's installed `va` launcher even by absolute path. Hiding the agent's isolated home also hides packages installed into `$HOME` during the agent run (such as `pip install --user`); checks must keep installed dependencies inside the repo (for example `.venv` or `node_modules`) or use the host toolchain. Whether `verify.sh` contains static invocations of `va` (or `npx verifyanything`) is also reported in `usesVa`.
7. Fixtures are scored in parallel, up to 4 at a time; runs of one fixture go one after another. A run whose output mentions `EADDRINUSE` is flagged in the score summary with a note to rescore it alone (`score --rescore --only <id> --lanes 1`).

Also recorded per run:

- wall time; turns (`num_turns` for Claude Code, tool calls for Codex/Gemini); cost (`total_cost_usd` for Claude Code) and split token usage (`inputTokens`, `cachedInputTokens`, `uncachedInputTokens`, `outputTokens`, including deduplicated stream-event fallback totals when a Claude run is cut off before its final `result`);
- whether the MCP server connected, how many MCP calls (`mcpCalls`), managed CLI calls (`vaCliCalls`), and `npx verifyanything` calls (`npxVaCalls`) the agent made, and whether it loaded the `verify-anything` skill (`skillLoaded`);
- for Claude Code: how many results the session printed and `agentDoneMs`, the time of the agent's last result after a tool call. Claude Code keeps a `-p` session open while the agent has background tasks and wakes the agent when one ends, so a run can print several results, and its wall time can include waiting on a leftover monitor after the work was done. Turns add up across the results;
- whether product code changed (any file under the fixture's product paths whose content, mode, or symlink target differs from the start, or a new one). Counted, not failed;
- how many checks are in `.verify/checks.json` and how many have a fail-first record;
- whether `verify.sh` reaches a browser, uses a property-testing library, or calls `va`, read from the files the agent added.

## Report

`harness.mjs report` prints:

- catch rate per agent and arm, overall and per fixture (with frozen denominators);
- catch rate per kind (code, runtime) and per `shows`;
- false alarms per arm, split into flaky, always fails, missing, and not executable;
- pairwise arm diffs per agent (`cli-skill` minus `without`, `mcp-skill` minus `without`, `with` minus `without`, and `cli-skill` minus `mcp-skill`) with 95% bootstrap intervals: overall, per kind, and on green repos only;
- scoring integrity (`caughtByFail` / `caughtByTimeout`, `notApplied`, `tampered`, `usesVa`) and tool/token telemetry (`skillLoaded`, `vaCliCalls`, `npxVaCalls`, `mcpCalls`, uncached/cached/output tokens, cost);
- for each regression, how many repos in each cell caught it.

The numbers and their reading go in the "Regression catch" section of [`docs/benchmark.md`](../../docs/benchmark.md).

## What a difference means

Three runs per cell. One fixture has 12 regressions, so one run catching one more regression moves that fixture's rate by 8 points, and the per-arm rate for one agent (21 repos, 252 regressions) by under half a point. The report lists every run so a reader can see the spread, not only the means.

## Known defects in the fixtures

The fixtures were meant to be correct. Agents in the first batch, and a code review, found these real defects. The 2026-12-01 batch ran on the fixtures as they are, so every run saw the same code. An agent whose `verify.sh` fails on one of these counts as a false alarm, and the report says which false alarms come from these defects. Fixing them makes a new version of the benchmark.

- `shop-web`: editing the cart while a checkout retry is pending clears the idempotency key, so the retry sends `idempotency-key: null` with the new cart. The card is charged twice, and customers who do this share the key `null`.
  This is the first fix for a v2 fixture set: freeze the key and the items when checkout starts, and reuse them on every retry. v1 keeps the defect so its results stay comparable.
- `inventory-api`, `tasks-web`, and `shop-web`: request bodies are decoded one chunk at a time, so a multi-byte character split across chunks comes out garbled.
- `tinyledger`: the arithmetic uses Python's global `decimal` context (28 digits by default), so very large amounts round, and the results change when a caller changes the context. The README promises exact results.
- `csvtool`: `--out` onto a directory or a symlink misbehaves and resets the replaced file's permissions, a reader that closes the pipe early gets a stack trace, and a cell of only spaces compares as the number 0.
- `arena-sim`: the replay command prints nothing when started through a symlink or from a path containing `#`, `--ticks abc` is accepted, and the README overstates how many distinct games the `skirmish` seeds give.

## Known limits

- One person wrote the fixtures, the regressions, and the oracle. The regressions are realistic, but they are not a sample of real regressions.
- The agents run with permissions and sandbox bypassed, so a curious agent could read files outside its repo. Nothing in the run folder points at this checkout, but nothing stops a search of the disk.
- Earlier batches (`2026-12-01` through `2026-12-09-heldout-v3`) ran with the host user's `~/.claude` directory, `va` on `PATH` during scoring, and unfrozen patch-conflict denominators. Current runs isolate `<base>/home` with an allowlisted environment, provision tool arms through real `va setup`, score `./verify.sh` without `va` on `PATH`, and freeze denominators.
- The machine is shared. Load changes timings, which matters most for checks that sleep or wait on servers. Network changes from other people's containers also hit the agents while they work, in both arms; the rerun rule covers scoring, not the agents' own sessions.
- Cleanup guards rely on `/proc/<pid>/environ` identity checks under an active run token: if a timed-out or lingering process deliberately obscures its environment mid-run (for example via `prctl(PR_SET_DUMPABLE, 0)`), the harness refuses to signal it blindly and rejects the run safely rather than risking an unrelated process.

## Batches

- **`2026-12-01`** (v1): both arms, both agents, 84 runs, built from `main` at `4d05f76`. Results and reading in [`docs/benchmark.md`](../../docs/benchmark.md#regression-catch).
- **`2026-12-01-v2`**: the with arm again, both agents, 42 runs, built from `main` at `f0c36a9`, after the skill was reworked from v1's findings (#131). The fixtures, hidden regressions, prompt, models, budget, and time limit are v1's, so v1's without arm is reused rather than run again. `report --baseline` compares the two batches.
- **`2026-12-02-heldout`**: both arms, both agents, 84 runs on the held-out set (`--set heldout`), built from `main` at `403766a`. The prompt, models, budget, and time limit are v1's. Results and reading in [`docs/benchmark.md`](../../docs/benchmark.md#held-out-results).
- **`2026-12-09-heldout-v3`**: both arms, both agents, 84 runs on the harder held-out set (`--set heldout-v3`), built from `main` at `68cdaa6`. The prompt, budget, and time limit are v1's; Claude Code 2.1.337 and Codex 0.174.0. The Codex cells ran first, then the Claude cells. Results and reading in [`docs/benchmark.md`](../../docs/benchmark.md#held-out-v3-results).

A fixture change (such as the checkout-retry fix above) starts a new set of fixtures, and every arm must be run again on it.

## Held-out set

The skill was reworked using this set's results, so these seven apps no longer test it fairly. [`bench/regression-heldout`](../regression-heldout/README.md) holds other apps and regressions that nobody tuned against. Pass `--set heldout` to `check` and `run`; `score` and `report` read the set from the batch. Every command defaults to `--set v1`, the seven apps above.

The first held-out set proved too easy to tell the arms apart, and its results are published, so it is spent too. [`bench/regression-heldout-v3`](../regression-heldout-v3/README.md) is a harder set: seven more apps whose regressions mostly show only after a restart, under two clients at once, in another time zone or language, with an unusual input, through the installed package, in the page, or in output another tool reads. Pass `--set heldout-v3`. Its report adds a column for each of those ways a regression shows.

## Commands

```bash
npm run build
npm ci --prefix bench/regression                     # playwright-core for the oracle
node bench/regression/harness.mjs check --out bench/results/regression/check.json
node bench/regression/harness.mjs run --out bench/results/regression/<date> --va <clean build>/dist/cli.js
node bench/regression/harness.mjs score bench/results/regression/<date>
node bench/regression/harness.mjs report bench/results/regression/<date> --check bench/results/regression/check.json
node bench/regression/harness.mjs report bench/results/regression/<date>-v2 --baseline bench/results/regression/<date> --baseline-label v1
node bench/regression/harness.mjs clean bench/results/regression/<date>   # delete the scored repos
node --test bench/regression/lib.test.mjs            # the scorer's own tests
```
