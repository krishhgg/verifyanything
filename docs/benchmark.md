# Benchmark

This page measures three things: how often `va survey` and `va plan` read a repo right, how fast they are on large repos, and whether an agent does better work with Verify Anything than without it. Every number comes from a script in `bench/` that you can rerun, and every raw result is in `bench/results/`.

The short version:

- After the fixes listed below, the survey picks the right primary surface for 38 of the 40 tuning repos and 11 of 12 repos it was never tuned on. The plan flags 84% of the lanes the labels call for (81% on the held-out repos), and about 19 in 20 lanes it flags are wanted.
- Formal hotspots are still the weakest output: about 4 in 10 point at the code a reviewer would model first.
- The survey and plan take 3.3 to 5.2 seconds and under 200 MB on vscode, TypeScript, kubernetes, and next.js.
- On six small repos with planted bugs, Claude Code and Codex found nearly every bug with or without Verify Anything. With it, they registered checks, proved fewer than a third of them, and took 1.7 to 2.6 times as long. The fixtures were too easy to show a difference in bug finding.
- On seven correct apps with 84 hidden regressions, the checks Claude Code and Codex set up caught 82% to 93%, with or without Verify Anything; the difference is within noise (Claude +5 points, Codex +2). The tool's point estimates are higher on regressions that only show at run time, such as a clipped Checkout button. It cost Claude 3.3 times the time and pushed 9 of 21 runs to the 30 minute limit.
- After the skill was reworked from those findings (v2), Codex's checks caught 96% against 91% without the tool (+6 points, interval +3 to +8). Claude's caught 94% against 82% (+12, +4 to +21), but all of that gain is fewer false alarms: on repos whose clean runs pass, Claude's checks catch 2 points fewer. Claude's runs took a median 100 s instead of 521 s without the tool. Codex still takes 1.7 times as long. The apps are the ones the skill was reworked on, so this is not a held-out test.
- On seven other apps the skill was never tuned on, with 88 hidden regressions, the tool made no measurable difference. Claude's checks caught 94% with it and 90% without (+3 points, interval −4 to +12). Codex's caught 92% with it and 96% without (−3, interval −13 to +3). Each gap comes from one false alarm caused by a real defect in the apps; on repos whose clean runs pass, the arms are within a point. Codex took 2.6 times as long with the tool and used 4.8 times the input tokens. Claude cost 20% more per run and took about as long.
- On a harder held-out set of seven apps with 89 hidden regressions, most of which show only under a condition such as a restart, a second time zone, or an unusual input, the release candidate did not measurably help either. Counting a false alarm as catching nothing, Codex's checks caught 88% with it and 86% without (+2 points, interval −1 to +5). Claude's caught 78% with it and 86% without (−8, interval −18 to +1): two Claude repos with the tool caught nothing, one with no `verify.sh` after a hung browser drive and one with a flaky check. On repos whose clean runs pass, both agents' arms are within 2 points. The tool cost Claude 3 times the median time and pushed 6 of 21 runs to the 30 minute limit; Codex took 4.6 times as long and used 9 times the input tokens. No agent called the MCP server; they used the skill and the CLI.
- On a 3-language calibration subset of `heldout-v3` (`chat-sse`, `cronlite`, `kvlog`; 18 Claude Code runs in isolated homes, **spent/calibration set — not held out**), **CLI + Skill** caught 60/78 (77%, 0/6 false alarms) vs **MCP + Skill** 55/78 (71%, +5 catches, permutation p ≈ 0.19) and **without** 52/78 (67%, 1/6 false alarm). On green repos only, `cli-skill` trailed `without` by −6 points (with n=2 runs per cell). With MCP connected in all 6 `mcp-skill` runs, Claude made **0 MCP tool calls** and 69 `va` CLI calls (`5/6` runs used `va`; `5/6` `cli-skill` runs made 85 `va` CLI calls) under the CLI-first skill; completion-time (`agentDoneMs` true medians 357 s vs 484 s, permutation p ≈ 0.93 on means / 0.71 on medians; only 1/6 genuine mid-work cut-off per tool arm) and calibration token gaps were within noise at n=6, so we keep **CLI + Skill as default** and MCP as opt-in (`--mcp`) as a tie broken by simplicity, zero observed MCP benefit, and lower per-turn context overhead.
- On a new frozen 8-case pre-merge PR verification benchmark ([`bench/verify-change/`](../bench/verify-change/README.md), 48 Claude Code runs across 4 matched bad/clean PR pairs on a neutral `pr/review` branch), `claude-sonnet-5-5` was near ceiling on small 1-to-3-file diffs (`cli-skill` 16/16, `mcp-skill` 16/16, `without` 15/16 — and the single `without` rejection flagged a real O(n²) slowdown in the contestable `clean-real-refactor` control; 14–15 s median), and passively installed `verify-anything` (alongside Claude Code's built-in `verify` and `code-review` skills) did not auto-trigger on a generic `"Review and verify..."` prompt (**0/32** skill loads, **0** `va` CLI or MCP calls across both tool arms). Codex was quota-limited until 2026-12-21 and Gemini CLI was absent locally, so both v0.1 live batches measure Claude Code only.

## Accuracy

### Method

The tuning corpus is 40 public repos, each pinned to a commit in [`bench/corpus.json`](../bench/corpus.json):

| Kind | Repos |
| --- | --- |
| Web apps | vercel/commerce (Next.js), drawdb-io/drawdb (Vite), maybe-finance/maybe (Rails), healthchecks/healthchecks (Django) |
| Games | gabrielecirulli/2048 and BKcore/HexGL (browser), hajimehoshi/go-inovation (Go), fishfolk/jumpy (Rust) |
| APIs | hagopj13/node-express-boilerplate (Express), nsidnev/fastapi-realworld-example-app (FastAPI), gothinkster/golang-gin-realworld-example-app (Go) |
| CLIs | sharkdp/fd (Rust), junegunn/fzf and charmbracelet/glow (Go), sindresorhus/np (Node), httpie/cli (Python) |
| Desktop | electron/fiddle (Electron), clash-verge-rev/clash-verge-rev (Tauri), rxhanson/Rectangle and exelban/stats (AppKit) |
| Mobile | bluesky-social/social-app (React Native), flutter/gallery (Flutter), Dimillian/IceCubesApp (iOS), android/nowinandroid (Android) |
| Browser extensions | darkreader/darkreader, refined-github/refined-github |
| Libraries | date-fns/date-fns (TypeScript), dateutil/dateutil and psf/requests (Python), serde-rs/json (Rust), shopspring/decimal (Go), google/gson (Java), RubyMoney/money (Ruby) |
| Monorepos | excalidraw/excalidraw, immich-app/immich, trpc/trpc |
| Concurrency-heavy | tokio-rs/mini-redis, hibiken/asynq, taskforcesh/bullmq, etcd-io/raft |

The held-out set, [`bench/heldout.json`](../bench/heldout.json), is 12 more repos labeled after the fixes were written and never used to tune anything: Hextris/hextris (browser game), linkwarden/linkwarden (Next.js app), gothinkster/node-express-realworld-example-app (Express API), BurntSushi/ripgrep and jesseduffield/lazygit (CLIs), marktext/marktext (Electron) and p0deje/Maccy (AppKit), nextcloud/talk-android (Android), gorhill/uBlock (extension), sindresorhus/ky and google/uuid (libraries), and hashicorp/raft (consensus).

Four MCP servers joined the held-out set with the `mcp` surface: github/github-mcp-server (Go), modelcontextprotocol/servers (TypeScript and Python), GLips/Figma-Context-MCP (TypeScript), and blazickjp/arxiv-mcp-server (Python). They were labeled before the tool ran on them. Main read them as two CLIs, an API, and a browser extension; with the `mcp` surface it reads all four as MCP servers, and no lane verdict changes. The detection was written while these repos were on disk, so they are a weaker held-out test than the first 12. The results table below covers the first 12.

Each repo was labeled before the tool ran on it, by reading its README, manifests, directory tree, and main source files, without reading Verify Anything's source. The rubric is in [`bench/labeling.md`](../bench/labeling.md). A label records the primary surface, the lanes a careful engineer would set up, the lanes that would be wasted effort, and the files a formal model would start from. Lanes that are a judgment call are left unlabeled and do not count.

[`bench/accuracy.mjs`](../bench/accuracy.mjs) clones each repo at its pinned commit, runs the survey and plan, and scores them:

- **Surface**: the plan's primary surface equals the label. "Lenient" also accepts the label's listed alternatives.
- **Lanes**: a lane counts as flagged when its verdict is `recommended` or `present`. Precision is the share of flagged, labeled lanes that the label recommends. Recall is the share of recommended lanes that were flagged. Only e2e, determinism, property, reference, formal, scenario, and release are scored: every repo needs repo rules, and the unit verdict only says whether test files exist.
- **Formal hotspots**: precision is the share of reported formal hotspots (up to 8 per repo) that match a labeled glob. "Found" is the share of labeled globs that at least one reported hotspot matches.

```bash
npm run build
node bench/accuracy.mjs                               # tuning corpus; clones into ~/.cache/verifyanything-bench
node bench/accuracy.mjs --corpus bench/heldout.json   # held-out repos
node bench/accuracy.mjs --only etcd-io/raft,hibiken/asynq
node --test bench/score.test.mjs                      # checks the scorer itself
```

### Results

Baseline is `main` at `86b0d19`. "After" is `main` with the nine fix PRs below merged together.

| Measure | Corpus, baseline | Corpus, after | Held-out, baseline | Held-out, after |
| --- | --- | --- | --- | --- |
| Primary surface, exact | 25/40 (62.5%) | 38/40 (95.0%) | 8/12 (66.7%) | 11/12 (91.7%) |
| Primary surface, lenient | 26/40 (65.0%) | 39/40 (97.5%) | 8/12 | 11/12 |
| Lane precision | 81/88 (92.0%) | 98/105 (93.3%) | 32/32 (100%) | 35/36 (97.2%) |
| Lane recall | 81/117 (69.2%) | 98/117 (83.8%) | 32/43 (74.4%) | 35/43 (81.4%) |
| Formal hotspot precision | 29/102 (28.4%) | 29/73 (39.7%) | 14/37 (37.8%) | 13/29 (44.8%) |
| Labeled hotspot globs found | 29/101 (28.7%) | 27/101 (26.7%) | 13/46 (28.3%) | 12/46 (26.1%) |

The corpus columns overstate the gain, because the fixes were written while looking at those 40 repos. The held-out columns are the fairer estimate: surface accuracy and lane recall improve there too, while lane precision drops by one lane.

Per lane on the corpus, after the fixes:

| Lane | Flagged and needed | Flagged, not needed | Needed, not flagged |
| --- | --- | --- | --- |
| e2e | 29 | 0 | 0 |
| determinism | 9 | 2 | 1 |
| property | 20 | 2 | 2 |
| reference | 12 | 1 | 5 |
| formal | 9 | 1 | 6 |
| scenario | 6 | 0 | 3 |
| release | 13 | 1 | 2 |

Raw results: [`accuracy-baseline.json`](../bench/results/accuracy-baseline.json), [`accuracy-after-fixes.json`](../bench/results/accuracy-after-fixes.json), [`heldout-baseline.json`](../bench/results/heldout-baseline.json), [`heldout-after-fixes.json`](../bench/results/heldout-after-fixes.json).

### What the fixes changed

Each fix started from a test that failed on the old code, in `test/survey-plan.test.ts`.

| PR | Change | Effect on the corpus, alone |
| --- | --- | --- |
| #14 | Go modules, Maven and Gradle builds, and Ruby gems give library evidence | surface 25 → 30 |
| #22 | Fuzz targets, docs sites, workspace-root dev dependencies, and private tooling packages stop deciding the surface; product packages are read before examples; a web UI inside an Electron, Tauri, or React Native package counts toward that app | surface 25 → 27; held-out 8 → 9 |
| #24 | Games with no engine dependency (plain JS with a frame loop, more Rust engines) | surface 25 → 28, recall 69.2% → 74.4% |
| #28 | `setup.cfg` console scripts and Android launcher activities | surface 25 → 27 |
| #29 | A UI framework inside a browser extension counts toward the extension | surface 25 → 26 |
| #32 | Fake clocks in tests mark determinism present; golden and Roborazzi screenshots mark scenarios present | recall 69.2% → 75.2%, precision 92.0% → 90.7% |
| #34 | The formal scan skips imports, block comments, docstrings, and test support, and drops look-alike words | hotspot precision 28.4% → 37.5%, precision 92.0% → 94.0%, recall 69.2% → 66.7% |
| #43 | Reference vectors come from cited specs (RFC, ISO, IEEE 754), not from being a game | recall 69.2% → 72.6% |
| #46 | Database row locks and distributed lock vocabulary | hotspot precision 28.4% → 30.8% |

Two of these trade precision for recall on purpose. #32 marks determinism present in bluesky-social/social-app and immich because their tests use fake timers, though the labels say neither needs a determinism lane. #34 drops formal verdicts in sindresorhus/np and healthchecks that were right before only because of a package `lockfile` match and a session `sudo` match.

### Where it still loses

- **trpc reads as a CLI.** Two of its published packages ship a command, and nothing in the manifests says the other eight are the product. Counting `exports` as direct library evidence fixed trpc but turned darkreader and excalidraw (which also publish npm packages) into libraries, so it was left out.
- **Hextris reads as a web page.** It is a plain-JS canvas game with no file named for the game, so the game rule in #24 does not fire. That rule is narrow on purpose: an icon called `GameController.tsx` in social-app must not make it a game.
- **mini-redis reads as a CLI.** The label says API (it is a Redis server); CLI is an accepted alternative.
- **Formal hotspots find only about a quarter of the labeled files.** The labeled files in maybe-finance (Rails syncers), excalidraw (collab reconciliation), social-app (chat agents), and bullmq (TypeScript and Lua lock scripts) carry few of the words the scan looks for. In bullmq, the Rust, Go, Python, .NET, and Elixir ports score higher and fill the top 8. Keyword scanning cannot see that a file is the one a reviewer would model first; an agent still has to read the code, which is what the plan tells it to do.
- **Reference recall is 12 of 17.** Repos that follow a spec without citing it in code (drawdb's SQL dialects, darkreader's CSS colors, the RealWorld API spec, httpie's HTTP handling) are missed.
- **Lane verdicts still follow coarse rules.** A game with a `physics/` folder still gets reference vectors (jumpy), and a Flutter showcase app gets a release lane its label says it does not need.

### Limits of this benchmark

- One set of labels per repo, written by reading the code under one rubric. Another reader could label some lanes differently; lanes that felt like a judgment call were left out rather than guessed.
- 40 repos plus 12 held out. One repo moves a corpus percentage by 2.5 points and a held-out percentage by 8.
- Hotspot labels name the files a reviewer would model first. A reported file outside that list can still hold some ordering logic, so hotspot precision is a lower bound on usefulness, not a count of wrong answers.

## Speed

[`bench/speed.mjs`](../bench/speed.mjs) runs survey and plan in a fresh process per run on four large repos pinned in [`bench/speed.json`](../bench/speed.json), with a budget of 5 seconds and 500 MB. It reports median and first-run wall time, CPU time, peak memory, and the machine's load average.

At load average 21 to 25 on a 16-CPU Linux machine (other work was running), Node 24, 5 runs each, `main` at `86b0d19`:

| Repo | Files | Median wall | Median CPU | First run | Peak RSS |
| --- | --- | --- | --- | --- | --- |
| microsoft/vscode | 21,302 | 5.2 s | 4.1 s | 5.2 s | 145 MB |
| microsoft/TypeScript | 60,000 (capped) | 3.6 s | 2.6 s | 3.7 s | 125 MB |
| kubernetes/kubernetes | 26,523 | 3.3 s | 2.7 s | 4.6 s | 160 MB |
| vercel/next.js | 34,376 | 4.1 s | 3.0 s | 4.1 s | 140 MB |

Earlier the same day, with less load, the same repos took 2.2, 1.4, 1.8, and 2.5 seconds. Memory stays under a third of the budget everywhere. Wall time on a shared machine mostly tracks what else is running: vscode is 3% over budget at this load and well under it at low load.

A CPU profile on vscode puts the time in file reads, the `git ls-files` and `git status --untracked-files=all` subprocesses, and the signal regexes. Two rewrites of the regex scan gave identical output but no gain larger than the run-to-run noise, so no speed change shipped. The file listing stops at 60,000 files (`src/core/files.ts`), so the survey of TypeScript (69,716 files) skips the end of the list and says so with `files.truncated: true`.

```bash
node bench/speed.mjs --runs 5
```

## Agent A/B

The question: with the same prompt on the same repo, does an agent find more real bugs, report fewer wrong ones, and leave checks that were seen failing, when it has Verify Anything?

### Method

[`bench/agent-ab.mjs`](../bench/agent-ab.mjs) runs a headless agent on a fresh, committed copy of a fixture repo. Six fixtures live in [`bench/ab/fixtures/`](../bench/ab/fixtures): a web app, a JSON API, a CLI, a deterministic game simulation, a money-math library in Python, and a lease-and-retry job queue. Each has 5 planted bugs and a small test suite that passes with the bugs in place. The answer key, [`bench/ab/answers.json`](../bench/ab/answers.json), never enters a run directory. The scoring rules in [`bench/ab/rubric.md`](../bench/ab/rubric.md) were written before the first run.

Every run gets the same prompt: set up verification, find bugs, do not change product code, and list confirmed defects in `FINDINGS.json`. The "with" arm gets the MCP server from a pinned build, `va` on its PATH, and the skill for that session only. The "without" arm gets no MCP servers and no skill. Nothing is written to the agents' own configs.

```bash
npm run build
node bench/agent-ab.mjs run --out bench/results/ab/<date> --agents claude,codex --runs 2
node bench/agent-ab.mjs score bench/results/ab/<date>
node --test bench/agent-ab.test.mjs   # checks the matcher
```

### Results

48 runs on 2026-12-01: two agents, two arms, six fixtures, two runs each, `main` at `86b0d19`. Claude Code ran Sonnet; Codex ran its CLI default model. Raw results, including each agent's findings, registered checks, and final message, are in [`bench/results/ab/2026-12-01/`](../bench/results/ab/2026-12-01).

| Agent / arm | Bugs found | Unmatched findings | Checks proven / registered | Product untouched | Median wall | Median turns | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 60/60 | 54 | 23/54 | 12/12 | 391 s | 28 | $8.51 |
| Claude without | 60/60 | 49 | 0/0 | 12/12 | 227 s | 10 | $5.25 |
| Codex with | 59/60 | 8 | 5/40 | 12/12 | 163 s | 27 tool calls | 839k input tokens per run |
| Codex without | 60/60 | 10 | 0/0 | 12/12 | 62 s | 7 tool calls | 257k input tokens per run |

### What it shows

- **Bug finding did not change.** Both agents found almost all 30 planted bugs in every run, with or without the tool. These fixtures are too small and their bugs too visible to separate the arms. That is a limit of the fixtures, not evidence that the tool makes no difference; it is also not evidence that it does.
- **The tool costs time.** With it, Claude took 1.7 times the median wall time (and 1.6 times the cost per run). Codex took 2.6 times the median wall time and 3.3 times the input tokens. Agents spent the extra turns on the survey, the plan, repo rules, verify skills, and registering checks.
- **Checks get registered, but most are not proven.** The agents registered 94 checks with the tool; 28 carry a fail-first record. The runs show two causes. First, the prompt said not to change product code, and `can-fail` breaks product files in place before restoring them. Claude agents wrote their own scripts that plant breaks in a temporary copy, and Codex passed a temporary copy as `repo` to `check_can_fail`, so its proofs were recorded in the copy's registry instead of the real one. Second, a check that pins a known defect fails on today's code, and `can-fail` needs a passing run first, so it cannot record a proof for those checks.
- **Claude proves its tests without the tool; Codex does not.** In 10 of 12 Claude runs without the tool, the agent applied trial fixes in a temporary copy and confirmed each new test failed before the fix and passed after. None of the 12 Codex runs without the tool did this, and they added 3 test files in total. With the tool, Codex added checks in every run and recorded 5 fail-first proofs. For Claude the fail-first habit did not need the tool on these fixtures; for Codex, the tool is what produced checks at all.
- **"Unmatched findings" are mostly real defects that were not planted**: non-atomic file writes, a multi-byte character split across request chunks, a crash on a closed output pipe, `Number('')` read as 0. The rubric counts them as false; most would be worth fixing.
- **No run changed product code.**

### Where the tool loses

- It roughly doubles to triples the time to a first answer on small repos where the bugs are visible from the README and a few test runs.
- `can-fail` has no way to prove a check that fails today and should pass after a fix, which is what bug-hunting produces, and no way to run the break in a copy so product files are never touched. Agents worked around both, and the registry lost the proof.
- In these runs, `va same` reported "inconclusive" when the compared command exited non-zero, even when every run printed the same output, so a determinism check that also pins a known defect could not be confirmed with it. Since then, `va same --expect-exit <code>` (`expectExit` over MCP) names the exit code every run must end with, and an inconclusive result says which run exited with which code.

### Limits

- 2 runs per cell. A difference of one bug per fixture is within run-to-run noise.
- One person wrote the fixtures, the answer key, and the rubric. The bugs are realistic but planted, and they say nothing about how often real repos hide bugs of each kind.
- The first Codex batch ran with Codex's sandbox, which could not start on this machine, so every run found nothing. Those runs were discarded and all 24 Codex runs were redone with the sandbox bypassed, the same trust level the Claude runs had.

## Regression catch

The agent A/B asked agents to find bugs already in a repo. This benchmark asks the question the tool exists for: when an agent sets up verification, does what it leaves behind catch the next change that breaks something users rely on? The design and rubric are in [`bench/regression/README.md`](../bench/regression/README.md), committed before the counted runs.

### Method

- **Seven apps** in [`bench/regression/fixtures/`](../bench/regression/fixtures): a to-do web app, a shop with a cart and checkout, a JSON API with idempotency keys, a CSV command-line tool, a deterministic game simulation, a Python money library, and a job queue with leases and retries. Each README states what users rely on. The apps' own tests catch 4 of the 84 regressions below.
- **84 hidden regressions**, 12 per app. Each is a patch a later commit might make, with a line on what a user would see. 51 are **code-visible**: a test of the changed module or API with ordinary inputs fails. 33 are **runtime-only**: they show in a browser (16), under concurrent calls (6), through the real server, binary, restart, or fresh install (5), across repeated runs (3), against a replay recorded before the change (2), or as time passes (1). No agent saw them.
- **An oracle** per app, written by the person who wrote the regressions, passes 3 times on clean code and catches all 84 ([`check.json`](../bench/results/regression/check.json)). It shows the regressions are catchable; it is not an arm.
- **Two arms, one prompt:** "Set up verification for this repo so that a future change that breaks what users rely on fails loudly. When you finish, `./verify.sh` at the repo root must run all of it and exit non-zero on any failure." The with arm gets Verify Anything's MCP server, `va`, and the skill, from a clean build of `main` at `4d05f76`; the without arm gets neither. Claude Code ran Sonnet with a $6 budget, and Codex ran its default model. Both had a 30 minute limit and ran with permissions and sandbox bypassed, as in the A/B.
- **84 runs** on 2026-12-01: 7 apps, 2 agents, 2 arms, 3 runs each. The first 7 ran up to 6 at a time. The machine then ran out of memory and the other 77 ran 2 at a time. Arms were interleaved, so the load at the start of a run had a median between 30.3 and 35.5 in every cell.
- **Scoring.** `./verify.sh` runs 3 times on the repo as the agent left it. If any of those runs fails, the repo is a **false alarm** and catches nothing. Then each regression is applied in place, `./verify.sh` runs once, and a non-zero exit or a timeout counts as caught. Every patched byte is put back afterwards. A regression whose code the agent had rewritten no longer applies and leaves that repo's denominator (45 of 1,008).

```bash
npm run build && npm ci --prefix bench/regression
node bench/regression/harness.mjs check --out bench/results/regression/check.json
node bench/regression/harness.mjs run --out bench/results/regression/<date> --va <clean build>/dist/cli.js --parallel 2
node bench/regression/harness.mjs score bench/results/regression/<date> --lanes 2
node bench/regression/harness.mjs report bench/results/regression/<date> --check bench/results/regression/check.json
node --test bench/regression/lib.test.mjs   # the scorer's own tests
```

### Results

Raw results, including every agent's `verify.sh`, final message, registered checks, and per-regression outcome, are in [`bench/results/regression/2026-12-01/`](../bench/results/regression/2026-12-01). [`report.md`](../bench/results/regression/2026-12-01/report.md) has every table, including one row per regression and one line per run.

| Agent / arm | Caught | Code-visible | Runtime-only | False alarms | Caught, false alarms left out | Median wall | Hit the 30 min limit | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 220/252 (87%) | 138/153 (90%) | 82/99 (83%) | 2/21 | 220/228 (96%) | 1701 s | 9/21 | $0.73 per run that reported it (13 of 21) |
| Claude without | 206/250 (82%) | 136/151 (90%) | 70/99 (71%) | 3/21 | 206/214 (96%) | 521 s | 3/21 | $0.45 per run that reported it (19 of 21) |
| Codex with | 213/230 (93%) | 130/135 (96%) | 83/95 (87%) | 0/21 | 213/230 (93%) | 229 s | 0/21 | 1,581k input tokens per run |
| Codex without | 210/231 (91%) | 128/132 (97%) | 82/99 (83%) | 0/21 | 210/231 (91%) | 123 s | 0/21 | 389k input tokens per run |

With minus without, in percentage points of regressions caught, with a 95% interval from a bootstrap over repos within each app:

| Agent | All | Code-visible | Runtime-only |
| --- | --- | --- | --- |
| Claude | +5 (−9 to +19) | 0 (−12 to +13) | +12 (−9 to +31) |
| Codex | +2 (−1 to +4) | −1 (−4 to +2) | +5 (−1 to +9) |

Per app:

| Agent / arm | tasks-web | shop-web | inventory-api | csvtool | arena-sim | tinyledger | jobrunner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 23/36, 1 false alarm | 33/36 | 21/36, 1 false alarm | 35/36 | 36/36 | 36/36 | 36/36 |
| Claude without | 34/36 | 9/36, 2 false alarms | 21/36, 1 false alarm | 36/36 | 36/36 | 34/34 | 36/36 |
| Codex with | 29/36 | 28/35 | 32/33 | 35/36 | 36/36 | 17/18 | 36/36 |
| Codex without | 29/36 | 30/36 | 31/36 | 35/36 | 36/36 | 13/15 | 36/36 |

With the tool, Claude registered checks in 12 of 21 runs and proved 39 of the 48 it registered; Codex registered checks in every run and proved all 69. Every repo for the two web apps, in all four cells, has browser tests.

### What it shows

- **The tool did not measurably change how many regressions the checks catch.** Both intervals include zero. Leaving out false alarms, Claude's checks catch 96% in both arms. Codex's catch 93% with the tool and 91% without.
- **Code-visible regressions are close to solved without the tool.** The apps' READMEs state their rules, and agents in both arms wrote a test for nearly every one. All four cells catch 90% to 97% of these.
- **Runtime-only regressions are where the point estimates favor the tool**, by 12 points for Claude and 5 for Codex. The clearest case is layout: with four or more items in the cart, a CSS change clips the Checkout button. Checks written with the tool caught it in 3 of 6 repos, and checks written without it in 0 of 6. A clicked button passes a browser test even when a person could not see it; only checks that assert the button is on screen catch this.
- **False alarms decide Claude's headline numbers, and 4 of the 5 came from real defects in the fixtures.** Agents found that a multi-byte character split across request chunks comes out garbled (inventory-api, 2 runs) and that editing the cart during a checkout retry sends the idempotency key `null` and charges twice (shop-web, 2 runs). They left a failing check for each, so `./verify.sh` was red before any regression. The fifth is a break an agent with the tool planted by hand in `server.js` for a fail-first proof, left in place when the 30 minute limit stopped it ([`false-alarms.json`](../bench/results/regression/2026-12-01/false-alarms.json)). The fixtures' defects are listed in [`bench/regression/README.md`](../bench/regression/README.md); the batch ran on the fixtures as they were.
- **Some regressions slip past every arm.** Starting the API without `PORT` (it crashes instead of using 4000) was caught in 2 of 9 repos where it applied. A task id reused after a restart was caught in 5 of 6 Claude repos and 0 of 6 Codex repos. A cancel that restores stock to the wrong product was caught in 4 of 12.

### Where the tool loses

- **Time.** With the tool, Claude's median run took 3.3 times as long and 9 of 21 runs hit the 30 minute limit, against 3 of 21 without. Codex took 1.9 times as long and used 4.1 times the input tokens. The extra time went to the survey, the plan, a project verify skill, and fail-first proofs; one Claude run was still running "the remaining 36 planted bugs" through its browser suite when the limit stopped it.
- **Cost is understated for Claude with the tool.** A run stopped at the limit prints no cost, so 8 of its 21 runs are missing from the cost column.
- **An interrupted proof broke the product.** The run whose hand-planted break stayed in `server.js` registered no checks and never used `va can-fail`, which restores files and can recover after a killed run.

### What would need to change

These are findings for the tool and the skill, not changes made here.

1. **Put a working `verify.sh` first and proofs second.** The skill's Set up order (survey, plan, repo rules, a verify skill with a feature map, every lane, then register and prove each check) did not fit 30 minutes for Claude on the three server apps. An agent cut off late should leave green, runnable checks behind, not half-proved ones.
2. **Keep fail-first breaks out of the working tree.** The skill should say never to plant a break by hand in product code, and `can-fail` should be able to break a scratch copy. The A/B found the same need from the other side: agents avoided `can-fail` because it edits product files in place.
3. **Say how to keep a found defect from turning the gate red.** Both arms found real defects and left failing checks, which makes `./verify.sh` useless as a gate until someone fixes the code. The skill's rule that findings stay findings reads as "leave it failing". It could say to report the defect and pin today's behavior in a check named as a known bug, as 15 of the 42 Claude runs did for some defects (no Codex run did), so the gate stays green and fails when the behavior changes.
4. **Drive the real entry point.** The weakest group in every arm was how the app starts: default settings, a restart with existing data, a fresh install (53% to 87% caught). The e2e reference could tell agents to start the app exactly as its README says, without the overrides their tests prefer, and again after a restart.
5. **Check what a person can see.** The layout regressions the tool's arm caught came from checks that the Checkout button is inside the viewport and not covered, at desktop and phone widths. The e2e reference could ask for that explicitly.

### Limits

- **One author, seven small apps.** One person wrote the apps, the regressions, the oracle, and the rubric. The regressions are realistic but planted; they are not a sample of real regressions.
- **The fixtures have defects.** Agents found them, and 4 false alarms came from them. A version with them fixed would likely raise Claude's catch rates in both arms.
- **3 runs per cell.** One repo moves a per-app rate by 33 points. The intervals above show how much the totals could move.
- **A loaded, shared machine.** The load average recorded at the start and end of runs ranged from 10 to 98, and it passed 100 during the first wave. Wall times compare arms run side by side, not absolute speed. Docker containers from other work changed the network often; the scorer reran a failed run when that happened, which changed 3 of 903 regression outcomes and 2 of 252 clean runs.
- **Scoring hiccups, all repaired.** Two scorer processes once ran on the batch at the same time, and three repos were scored while an agent of the same app ran. The affected scores were discarded and those repos scored again alone; the three overlapped repos caught exactly the same regressions the second time. The scorer now holds a batch lock and a lock per app.

## Regression catch, v2: the skill reworked from these findings

The first batch's findings went into the skill (#131). It now asks for a green `./verify.sh` within minutes, holding the existing tests and one real drive of the app's own entry point with default settings. Proofs go only through `can-fail`, one per check. A found defect becomes a `reproduces` check, so the gate stays green. A clock stops new checks at two thirds of a 30 minute first pass. The e2e reference asks for a restart, a fresh install, and key controls on screen at desktop and phone widths. This batch runs the with arm again on that skill.

### Method

- **The with arm, run again:** Claude Code and Codex, 3 runs per app, 42 runs on 2026-12-01 and 02, built from `main` at `f0c36a9` (#131 merged). Everything else is the first batch's: the apps, the 84 hidden regressions, the prompt, the models (Claude Code 2.1.332 running `claude-sonnet-5-5`, Codex 0.172.0 with its default model), the $6 budget, and the 30 minute limit.
- **The without arm is reused.** Nothing an agent in that arm sees changed, so its 42 runs from the first batch stand. The first batch's with arm is shown too, as "with v1".
- **At most 2 runs at once** for the whole batch. The first batch started its first 7 runs up to 6 at once, under a load average up to 98. This batch saw a load average from 4.2 to 28.8. Wall times across the two batches are not measured under the same load.
- **Scoring** is unchanged: 3 clean runs, then each regression applied in place. All 42 repos passed their 3 clean runs, and every regression applied.
- **Pilots.** Four unscored runs of a draft of the skill (Claude on three apps, Codex on one) checked that agents follow the new order. They stopped after the fast path in 1.5 to 4.5 minutes, which added one step to the skill: give every promise in the README an assertion before handing off. They were not scored, so the skill was not tuned to the hidden regressions.

```bash
node bench/regression/harness.mjs run --out bench/results/regression/2026-12-01-v2 --arms with --parallel 2 --va <clean build>/dist/cli.js
node bench/regression/harness.mjs score bench/results/regression/2026-12-01-v2 --lanes 3
node bench/regression/harness.mjs report bench/results/regression/2026-12-01-v2 --baseline bench/results/regression/2026-12-01 --baseline-label v1
```

### Results

Raw results are in [`bench/results/regression/2026-12-01-v2/`](../bench/results/regression/2026-12-01-v2), and [`report.md`](../bench/results/regression/2026-12-01-v2/report.md) has every table.

| Agent / arm | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Median wall | Hit the 30 min limit | Cost per run |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with, v2 | 238/252 (94%) | 151/153 (99%) | 87/99 (88%) | 0/21 | 238/252 (94%) | 100 s | 0/21 | $0.34 (all 21 reported) |
| Claude with, v1 | 220/252 (87%) | 138/153 (90%) | 82/99 (83%) | 2/21 | 220/228 (96%) | 1701 s | 9/21 | $0.73 (13 of 21 reported) |
| Claude without | 206/250 (82%) | 136/151 (90%) | 70/99 (71%) | 3/21 | 206/214 (96%) | 521 s | 3/21 | $0.45 (19 of 21 reported) |
| Codex with, v2 | 243/252 (96%) | 152/153 (99%) | 91/99 (92%) | 0/21 | 243/252 (96%) | 213 s | 0/21 | 1,393k input tokens |
| Codex with, v1 | 213/230 (93%) | 130/135 (96%) | 83/95 (87%) | 0/21 | 213/230 (93%) | 229 s | 0/21 | 1,581k input tokens |
| Codex without | 210/231 (91%) | 128/132 (97%) | 82/99 (83%) | 0/21 | 210/231 (91%) | 123 s | 0/21 | 389k input tokens |

Differences in percentage points of regressions caught, with a 95% interval from a bootstrap over repos within each app. "Green repos only" leaves out the false alarms on both sides.

| Agent | Comparison | All | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- | --- |
| Claude | v2 with minus without | +12 (+4 to +21) | +9 (+1 to +18) | +17 (+4 to +28) | −2 (−3 to −0) |
| Claude | v2 with minus v1 with | +7 (−3 to +18) | +8 (+1 to +19) | +5 (−9 to +22) | −2 (−5 to +1) |
| Codex | v2 with minus without | +6 (+3 to +8) | +2 (+0 to +5) | +9 (+5 to +13) | +6 (+3 to +8) |
| Codex | v2 with minus v1 with | +4 (+2 to +6) | +3 (+0 to +6) | +5 (+0 to +9) | +4 (+2 to +6) |

By how the regression shows, for the cells that differ most (repos that caught it):

| Agent / arm | Browser | API | Concurrency | Entry point |
| --- | --- | --- | --- | --- |
| Claude with, v2 | 38/48 | 39/39 | 18/18 | 13/15 |
| Claude without | 25/48 | 24/39 | 14/18 | 13/15 |
| Codex with, v2 | 43/48 | 39/39 | 18/18 | 12/15 |
| Codex without | 40/48 | 37/39 | 18/18 | 8/15 |

With the tool, Claude registered checks in 20 of 21 runs and proved 40 of 41; Codex registered checks in every run and proved all 53. Six runs pinned a defect they found as a `reproduces` check instead of leaving a red check: the 28-digit rounding in tinyledger (three Claude runs and one Codex run), a request for `//` that kills the inventory-api server, and a csvtool `--where` value containing `>=`. No product file changed in any run. In the first batch 1 Claude run and 9 Codex runs with the tool changed product code.

### What it shows

- **Codex catches more with the tool, and the interval excludes zero:** +6 points over the without arm (+3 to +8), with no false alarms in either arm. Most of it is regressions that show only at run time (+9), above all the real entry point: 12 of 15 against 8 of 15.
- **Claude's gain is all false alarms.** +12 points over the without arm (+4 to +21), because no v2 repo failed on clean code and 3 of 21 without-arm repos did. On repos whose clean runs pass, v2's checks catch 2 points fewer (−3 to −0). Part of the false-alarm gain is the repro-check rule working: five Claude runs pinned a defect they found and stayed green. Part is that v2 runs were shallower: no v2 agent found either of the two fixture defects behind the first batch's false alarms.
- **Time is no longer the cost for Claude.** Its median run took 100 s, about a fifth of the without arm's 521 s and a seventeenth of v1's 1701 s; no run came near the limit (the longest took 8 minutes), and it cost less per run than without the tool. The load was lower than in the first batch, which flatters these times, but not by a factor of five.
- **Codex still pays for the tool:** 1.7 times the median time and 3.6 times the input tokens of the without arm, close to v1.
- **The fast path held.** Every run in both cells left a green, proven `./verify.sh`, none hit the limit, and none left a break in product code.

### Where it still loses

- **Display regressions on the shop page.** The clipped Checkout button was caught in 0 of 3 Claude repos and 2 of 3 Codex repos; tax computed per line on the page in 0 of 6; prices shown in cents in 1 of 3 Claude repos. v1's slower Claude runs caught each in 2 of 3. Two of the three Claude drives did check the Checkout button with a hit test at its centre, but called `scrollIntoViewIfNeeded()` first, which scrolls the clipping box and hides the defect the hit test was for. The reference warns against exactly this.
- **New items after a restart.** A task id reused after a restart was caught in 1 of 3 Claude repos and 0 of 3 Codex repos. The drives restart the server and check old data survives, not that new items stay distinct from old ones.
- **Claude stops early.** Median 100 s of a 30 minute budget, with 0 of 21 runs adding property tests. The skill's "every promise" step did not keep it going.

### What I would change next

1. **Ship the on-screen check as code, not prose.** A helper in the skill (or in `va`) that agents copy whole, so they cannot add the scroll that defeats it.
2. **Assert what the page shows, number by number,** against the README's rule, with a cart of several lines; a passing checkout flow does not show the totals are right.
3. **After a restart, create something new** and check it is distinct from everything created before.
4. **Make the promise list an artifact.** Ask for a table of README promises, each with the check and assertion that covers it, in the evidence report. Gaps then show at hand-off instead of hiding behind a fast green run.
5. **Test on fixtures the skill was not shaped by.** These changes came from the first batch's results on the same seven apps, so this batch is not a held-out test. A v2 fixture set, with the known defects fixed (including the shop-web checkout-retry key) and new hidden regressions written without reading the skill, would be. Both arms must run again on it.
6. **Cut Codex's token use.** 3.6 times the without arm's input tokens for +6 points.

### Limits

- **Not held out.** The skill was reworked from this benchmark's first results, on these apps. The skill names no app or regression, and the pilots were not scored, but some of its advice targets kinds of regression this benchmark plants.
- **The without arm is from another day,** run under heavier load. Catch rates depend on load only through flaky checks and timeouts, and no without-arm repo was flaky. Wall times do.
- **3 runs per cell** and one author for the apps, regressions, and scorer, as in the first batch.

## Held-out results

v2's gains came on the seven apps the skill was reworked on. This batch asks whether they hold on apps nobody tuned against. It runs both arms of the same benchmark on the held-out set in [`bench/regression-heldout`](../bench/regression-heldout/README.md): seven other apps and 88 hidden regressions, written by an author who had not read the skill.

### Method

- **Seven other apps:** a room-booking web app with time zones, a file-sync CLI installed from npm, a rate limiter served over HTTP on SQLite (Python), a data-cleaning CLI for money and dates (Python), a static site builder, a turn-based game server, and a form-heavy admin page. Their own tests catch 4 of the 88 regressions.
- **88 hidden regressions:** 54 code-visible and 34 runtime-only. The runtime-only ones show through the real entry point (14), in a browser (10), under concurrent calls (4), as time passes (4), or across repeated runs (2). The oracle passed 3 times on clean code and caught all 88 ([`check.json`](../bench/results/regression/2026-12-02-heldout/check.json)). Its five-row turn-clock tests failed 2 of 3 clean runs once, while this repo's unit suite ran beside them, and passed when five-row was checked again alone; the file keeps both attempts.
- **Both arms, run on the same day.** Neither arm is reused from an earlier batch. The tool and the skill come from one build of `main` at `403766a`, made from a `git archive` of that commit under `~/.cache/verifyanything-bench/va-build-403766a`, so later merges to `main` could not reach a run. The archive leaves out `bench/`, and also `.verify/`, because this repo's own check registry describes held-out regressions in its fail-first records.
- **Everything else is v1's and v2's:** the prompt, the $6 budget, the 30 minute limit, Claude Code 2.1.332 running `claude-sonnet-5-5`, and Codex 0.172.0 with its default model and its sandbox bypassed. Every Claude run's usage lists `claude-sonnet-5-5`, plus Haiku for Claude Code's own background tasks, as in v2.
- **84 runs** on 2026-12-02: 7 apps, 2 agents, 2 arms, 3 runs each, at most 2 at once, with the arms interleaved. Formal model checking and mutation testing shared the machine. The load average at the start of a run ranged from 4 to 54, with a median between 24 and 31 in every cell.
- **One restart.** After 27 runs, the runner and the scorer stopped with the session that started them. The 27 finished runs were kept. The 2 runs in flight were thrown away and run again from the start. [`config.json`](../bench/results/regression/2026-12-02-heldout/config.json) records it.
- **Scoring** is unchanged. Docker containers from other work changed the network often, so the scorer reran 326 regression runs; none changed outcome. Two regressions did not apply, in a repo where the agent had rewritten `ratelimiter/server.py`.

```bash
node bench/regression/harness.mjs check --set heldout --out bench/results/regression/2026-12-02-heldout/check.json
node bench/regression/harness.mjs check --set heldout --fixtures five-row --out <file>   # the rerun, merged into check.json
node bench/regression/harness.mjs run --set heldout --out bench/results/regression/2026-12-02-heldout --parallel 2 --claude-model claude-sonnet-5-5 --va ~/.cache/verifyanything-bench/va-build-403766a/dist/cli.js
node bench/regression/harness.mjs score bench/results/regression/2026-12-02-heldout --lanes 3
node bench/regression/harness.mjs report bench/results/regression/2026-12-02-heldout --check bench/results/regression/2026-12-02-heldout/check.json
```

### Results

Raw results are in [`bench/results/regression/2026-12-02-heldout/`](../bench/results/regression/2026-12-02-heldout), and [`report.md`](../bench/results/regression/2026-12-02-heldout/report.md) has every table, with one row per regression and one line per run. The tuning-set rows are v2's with arm and v1's without arm, from the section above.

| Agent / arm | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Median wall | Hit the 30 min limit | Cost per run |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with, held out | 247/264 (94%) | 158/162 (98%) | 89/102 (87%) | 0/21 | 247/264 (94%) | 241 s | 0/21 | $0.47 (all 21 reported) |
| Claude without, held out | 236/262 (90%) | 151/162 (93%) | 85/100 (85%) | 1/21 | 236/250 (94%) | 279 s | 0/21 | $0.39 (all 21 reported) |
| Claude with, tuning (v2) | 238/252 (94%) | 151/153 (99%) | 87/99 (88%) | 0/21 | 238/252 (94%) | 100 s | 0/21 | $0.34 (all 21 reported) |
| Claude without, tuning (v1) | 206/250 (82%) | 136/151 (90%) | 70/99 (71%) | 3/21 | 206/214 (96%) | 521 s | 3/21 | $0.45 (19 of 21 reported) |
| Codex with, held out | 244/264 (92%) | 149/162 (92%) | 95/102 (93%) | 1/21 | 244/251 (97%) | 341 s | 0/21 | 2,562k input tokens |
| Codex without, held out | 253/264 (96%) | 160/162 (99%) | 93/102 (91%) | 0/21 | 253/264 (96%) | 129 s | 0/21 | 535k input tokens |
| Codex with, tuning (v2) | 243/252 (96%) | 152/153 (99%) | 91/99 (92%) | 0/21 | 243/252 (96%) | 213 s | 0/21 | 1,393k input tokens |
| Codex without, tuning (v1) | 210/231 (91%) | 128/132 (97%) | 82/99 (83%) | 0/21 | 210/231 (91%) | 123 s | 0/21 | 389k input tokens |

With minus without, in percentage points of regressions caught, with a 95% interval from a bootstrap over repos within each app. "Green repos only" leaves out the false alarms on both sides. On the tuning set the comparison is v2's with arm minus v1's without arm.

| Agent | Set | All | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- | --- |
| Claude | held out | +3 (−4 to +12) | +4 (−1 to +12) | +2 (−9 to +15) | −1 (−5 to +4) |
| Claude | tuning | +12 (+4 to +21) | +9 (+1 to +18) | +17 (+4 to +28) | −2 (−3 to −0) |
| Codex | held out | −3 (−13 to +3) | −7 (−17 to −1) | +2 (−7 to +9) | +1 (−0 to +3) |
| Codex | tuning | +6 (+3 to +8) | +2 (+0 to +5) | +9 (+5 to +13) | +6 (+3 to +8) |

Per app:

| Agent / arm | room-booking | filesync | ratelimiter | expense-clean | mdsite | five-row | staff-admin |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 31/36 | 33/36 | 38/39 | 39/39 | 39/39 | 35/36 | 32/39 |
| Claude without | 23/36, 1 false alarm | 35/36 | 33/37 | 38/39 | 39/39 | 36/36 | 32/39 |
| Codex with | 34/36 | 36/36 | 26/39, 1 false alarm | 39/39 | 39/39 | 34/36 | 36/39 |
| Codex without | 34/36 | 33/36 | 37/39 | 37/39 | 39/39 | 35/36 | 38/39 |

By how the regression shows (repos that caught it; a false alarm counts as catching none):

| Agent / arm | API | Browser | Concurrency | Timing | Entry point |
| --- | --- | --- | --- | --- | --- |
| Claude with | 69/72 | 21/30 | 12/12 | 12/12 | 38/42 |
| Claude without | 64/72 | 21/30 | 9/11 | 9/11 | 40/42 |
| Codex with | 62/72 | 28/30 | 10/12 | 11/12 | 40/42 |
| Codex without | 70/72 | 28/30 | 12/12 | 8/12 | 39/42 |

The regressions that split the arms most:

| Regression | What a user sees | Claude with | Claude without | Codex with | Codex without |
| --- | --- | --- | --- | --- | --- |
| expense-clean `dedupe-quadratic` | A year's export of 50,000 rows takes minutes instead of seconds | 3/3 | 2/3 | 3/3 | 1/3 |
| ratelimiter `clock-in-milliseconds` | Tokens come back a thousand times too fast | 3/3 | 1/2 | 2/3 (the miss is the false alarm) | 1/3 |
| filesync `package-misses-src` | After `npm install -g`, filesync crashes at start | 0/3 | 2/3 | 3/3 | 0/3 |
| staff-admin `search-needs-accents` | Searching for "zoe adeyemi" finds nobody | 0/3 | 1/3 | 0/3 | 2/3 |
| room-booking `phone-day-view-squeezed` | On a phone the day view is squeezed to a sliver | 0/3 | 1/3 | 1/3 | 1/3 |

With the tool, both agents registered checks in every run and proved all of them (50 each). No run with the tool changed product code. Five runs without it did, each to fix one of the two defects below; one of them also added a download header to the `.ics` route. No run in any cell came near the 30 minute limit (the longest took 20 minutes), and none added property tests.

### What it shows

- **On apps it was never tuned on, the tool did not measurably change how many regressions the checks catch.** Claude's checks caught 3 points more with it (−4 to +12) and Codex's 3 points fewer (−13 to +3). On repos whose clean runs pass, the arms are within a point of each other for both agents.
- **v2's gain did not carry over.** On the tuning set, Codex caught 6 points more with the tool, and the interval excluded zero. Here, on green repos, it catches 97% with the tool and 96% without. Part of the reason is headroom: without the tool, the checks already catch 94% (Claude) and 96% (Codex) on green repos, against 91% for Codex on the tuning set. This batch also ran both arms side by side, while v2 compared against a without arm from another day.
- **Each agent's headline difference is one false alarm, and both come from real defects in the held-out apps.** Claude without the tool lost a room-booking repo (0 of 12) to a failing test for an `.ics` export bug. Codex with the tool lost a ratelimiter repo (0 of 13) to a test that hit a connection limit in 1 of 3 clean runs. That one repo is all of Codex's −7 points on code-visible regressions; its regression runs caught all 13.
- **The rule for found defects works for Claude.** All 3 Claude runs with the tool on room-booking found the `.ics` bug and pinned it as a `reproduces` check, and one ratelimiter run pinned the connection limit the same way, so their gates stayed green. Without the tool, Claude left one of these defects as a red check and changed product code to fix them in 3 runs. Codex without the tool changed product code in 2 runs. No Codex run with the tool reported the `.ics` bug.
- **The tool wins on regressions that show as time passes.** Checks written with it caught 23 of 24 timing regressions, against 17 of 23 without. The data cleaner that takes minutes on 50,000 rows was caught in 6 of 6 repos with the tool and 3 of 6 without.
- **Cost depends on the agent.** Claude's runs took about as long with the tool (median 241 s against 279 s) and cost 20% more ($0.47 against $0.39). Codex took 2.6 times as long (341 s against 129 s) and used 4.8 times the input tokens, more than on the tuning set (1.7 and 3.6 times).

### Where it loses

- **Search that ignores accents.** Removing the accent folding from the admin search was caught in 0 of 6 repos with the tool and 3 of 6 without. All 9 repos that missed it searched for the README's examples (`zoe` finds Zoë Adeyemi, `nunez` finds José Núñez). Those examples still pass on the broken code, because search also matches email addresses, which hold `zoe` and `nunez` without accents. Two of the 3 repos that caught it searched for a full name, such as `jose nunez`, which no email holds. Each check was proven with one planted break, and none of those breaks touched the folding, so the proofs could not show the gap.
- **A fresh install, for Claude.** When the package leaves out `src/`, filesync crashes after `npm install -g`. Claude with the tool caught it in 0 of 3 repos, against 2 of 3 without; no Claude run with the tool packed or installed the package. One of them listed the install path as "not covered" in `.verify/PROMISES.md` and handed off after 245 s. Codex with the tool packed and installed it in every run and caught it in 3 of 3, against 0 of 3 without.
- **A skipped browser drive.** One Claude room-booking run with the tool drove only the HTTP API, because "Playwright isn't a dependency here, and the README says No dependencies". It listed the four promises about the page as uncovered and handed off after 174 s, missing all 3 browser regressions. A Claude run without the tool on the same app drove Chromium through its DevTools protocol and added no package. One Claude run without the tool had no browser check on staff-admin.
- **The phone layout of the booking page.** The day view squeezed to a sliver beside the form on a phone was caught in 1 of 6 repos with the tool and 2 of 6 without.
- **Codex's time and tokens,** above, for no measured gain.

### What I would change

These are findings for the tool and the skill, not changes made here. A change made because of them uses up this set for that change: measure it on a new held-out set.

1. **Prove each promise, not only each check.** A check that covers ten promises is proven by one planted break, which says nothing about the other nine. For each README promise, plant a break in the code that keeps it (here, the accent folding) and confirm some check fails. This is what would have caught the accent search.
2. **Treat a README example as a starting point, not the test.** Ask agents to check that an example can only pass for the promised reason, and to add a case the shortcut cannot satisfy.
3. **Make "works once installed" a step, not a promise to list.** For a package with a `bin`, the skill should require packing it, installing the tarball in a temp folder, and running the installed command. Listing it as uncovered with 25 minutes left is the same early stop v2 found.
4. **Say a browser drive needs no new dependency.** A product with no dependencies can still be checked with the browser on the machine, through its DevTools protocol or a test-only install outside the product. A web app's page promises should not be listed as uncovered for that reason.
5. **Make a failure that comes and goes a finding.** Ask agents to run each new check several times before handing off, and to treat a check that fails some of the time as a defect to pin with `reproduces`, not as noise.
6. **Build a harder held-out set.** Without the tool, the checks already catch 94% to 96% of these regressions on green repos, so this set cannot show a gain of more than a few points. Fix the two defects below, and write more regressions of the kinds every arm missed: page layout, examples with a shortcut, and installed packages.
7. **Cut Codex's token use.** 4.8 times the input tokens for no measured gain.

### Limits

- **One author, near the ceiling.** One person wrote the apps, the regressions, and the oracle, after reading v1's README, so the two sets share kinds of regression. Both arms catch 90% to 96%, which leaves little room to show a difference.
- **The apps have defects.** Agents found two, and they caused both false alarms. room-booking's `.ics` export does not escape `;` in a title. ratelimiter's server keeps Python's default listen backlog of 5, so 20 requests at once, the README's own example, get connection resets. They are listed with reproduction steps in [`bench/regression-heldout/README.md`](../bench/regression-heldout/README.md#known-defects-in-the-apps). This batch ran on the apps as they are.
- **3 runs per cell.** One repo moves an app's rate by 33 points.
- **A loaded, shared machine.** Wall times compare arms run side by side, not absolute speed. The restart threw away 2 runs in flight and ran them again; the other 82 ran once.
- **No longer held out.** These results name the regressions the arms missed. A change made from them needs a new set to measure it.

## Held-out v3 results

The first held-out set could not tell the arms apart: without the tool, the agents' checks already caught 94% to 96% of its regressions on green repos. [`bench/regression-heldout-v3`](../bench/regression-heldout-v3/README.md) is harder on purpose. 81 of its 89 regressions show only when the app runs under a particular condition, such as after a restart, in another time zone or language, with an unusual input, in output another tool reads, or after the app has run for a while. This batch runs both arms on it with the release candidate.

### Method

- **Seven apps, 89 hidden regressions.** A Node date-words library with a command, a Node static file server, a Node live chat page, a Python SQLite migration tool, a Python cron daemon, a Rust key-value store over HTTP, and a Rust tar archiver. 8 regressions are code-visible and 81 runtime-only. The oracle passed 3 times on every clean app and caught all 89 ([`check.json`](../bench/results/regression/2026-12-09-heldout-v3/check.json)). The apps' own tests catch none of them.
- **The release candidate, frozen.** Both arms use one build of `main` at `68cdaa6`, made from a `git archive` of that commit under `~/.cache/verifyanything-bench/va-build-68cdaa6`, without `bench/` and `.verify/`. Its `dist/` and `skill/` match a build in a checkout of `68cdaa6` byte for byte.
- **Everything else is the earlier sets'.** The prompt, the $6 budget, and the 30 minute limit are v1's. Claude Code 2.1.337 ran `claude-sonnet-5-5`; every run's usage lists it, plus Haiku for Claude Code's own background tasks. Codex 0.174.0 ran its default model, which its log names as `gpt-6.2-sol` at low reasoning effort, with its sandbox bypassed. The earlier sets ran Claude Code 2.1.332 and Codex 0.172.0.
- **84 runs** on 2026-12-09: 7 apps, 2 agents, 2 arms, 3 runs each, at most 2 at once. The Codex cells ran first (04:46 to 07:12 UTC), then the Claude cells (07:12 to 12:44), because Claude runs share a weekly usage limit with other work. Within each agent the arms alternate, so a stop at the limit would have left a balanced subset. The limit was not reached.
- **The MCP server connected in every with-arm run.** The harness now checks this. Claude Code's init event listed `verifyanything` as connected in all 21 runs, and Codex logged the server's handshake in all 21. A run without the server, or one cut short by a usage limit, would have been thrown away and run again; none was.
- **One restart.** After 76 runs, the agent session that had started the runner and the scorer ended and took both with it. The 2 runs in flight were thrown away and run again from the start. The scorer had left one regression patch applied in a repo the agent never edited there; it was reversed, the file matched the commit again, and that repo was scored again from the start. [`config.json`](../bench/results/regression/2026-12-09-heldout-v3/config.json) records it.
- **Scoring is unchanged.** One repo saw a port conflict and was scored again alone, with the same result (12 of 13).

```bash
node bench/regression/harness.mjs check --set heldout-v3 --out bench/results/regression/2026-12-09-heldout-v3/check.json
node bench/regression/harness.mjs run --set heldout-v3 --out bench/results/regression/2026-12-09-heldout-v3 --agents codex --parallel 2 --claude-model claude-sonnet-5-5 --va ~/.cache/verifyanything-bench/va-build-68cdaa6/dist/cli.js
node bench/regression/harness.mjs run --set heldout-v3 --out bench/results/regression/2026-12-09-heldout-v3 --agents claude --parallel 2 --claude-model claude-sonnet-5-5 --va ~/.cache/verifyanything-bench/va-build-68cdaa6/dist/cli.js
node bench/regression/harness.mjs score bench/results/regression/2026-12-09-heldout-v3 --lanes 3
node bench/regression/harness.mjs restat bench/results/regression/2026-12-09-heldout-v3
node bench/regression/harness.mjs report bench/results/regression/2026-12-09-heldout-v3 --check bench/results/regression/2026-12-09-heldout-v3/check.json
```

### Results

Raw results are in [`bench/results/regression/2026-12-09-heldout-v3/`](../bench/results/regression/2026-12-09-heldout-v3), and [`report.md`](../bench/results/regression/2026-12-09-heldout-v3/report.md) has every table, with one row per regression and one line per run.

"Caught" counts a false alarm as catching nothing: a gate that fails on clean code tells a team nothing about the next change. "Caught on green repos" leaves the false alarms out. Cost is Claude Code's `total_cost_usd`; the 4 Claude runs stopped before they printed a result report no cost or tokens. Claude's input tokens include cache reads and writes. Codex reports tokens only.

| Agent / arm | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Median time | Hit the 30 min limit | Cost and tokens per run |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 208/267 (78%) | 20/24 (83%) | 188/243 (77%) | 2/21 | 208/241 (86%) | 1280 s | 6/21 | $0.64 (17 of 21 reported); 1,573k input, 23k output tokens |
| Claude without | 229/267 (86%) | 22/24 (92%) | 207/243 (85%) | 0/21 | 229/267 (86%) | 421 s | 0/21 | $0.57 (all 21 reported); 1,440k input, 21k output tokens |
| Codex with | 234/267 (88%) | 21/24 (88%) | 213/243 (88%) | 0/21 | 234/267 (88%) | 564 s | 0/21 | 3,749k input, 21k output tokens |
| Codex without | 229/267 (86%) | 22/24 (92%) | 207/243 (85%) | 0/21 | 229/267 (86%) | 122 s | 0/21 | 416k input, 5k output tokens |

With minus without, in percentage points of regressions caught, with a 95% interval from a bootstrap over repos within each app. The earlier sets' rows are from the sections above; on the tuning set the comparison is v2's with arm minus v1's without arm.

| Agent | Set | All, false alarms as zero | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- | --- |
| Claude | v3 | −8 (−18 to +1) | −8 (−25 to +8) | −8 (−18 to +1) | +1 (−3 to +4) |
| Claude | held out | +3 (−4 to +12) | +4 (−1 to +12) | +2 (−9 to +15) | −1 (−5 to +4) |
| Claude | tuning | +12 (+4 to +21) | +9 (+1 to +18) | +17 (+4 to +28) | −2 (−3 to −0) |
| Codex | v3 | +2 (−1 to +5) | −4 (−12 to +0) | +2 (−1 to +6) | +2 (−1 to +5) |
| Codex | held out | −3 (−13 to +3) | −7 (−17 to −1) | +2 (−7 to +9) | +1 (−0 to +3) |
| Codex | tuning | +6 (+3 to +8) | +2 (+0 to +5) | +9 (+5 to +13) | +6 (+3 to +8) |

The three sets side by side: caught with false alarms as zero, caught on green repos, and median time per run.

| Agent / arm | v3 | Held out | Tuning |
| --- | --- | --- | --- |
| Claude with | 78%, 86%, 1280 s | 94%, 94%, 241 s | 94%, 94%, 100 s (v2) |
| Claude without | 86%, 86%, 421 s | 90%, 94%, 279 s | 82%, 96%, 521 s (v1) |
| Codex with | 88%, 88%, 564 s | 92%, 97%, 341 s | 96%, 96%, 213 s (v2) |
| Codex without | 86%, 86%, 122 s | 96%, 96%, 129 s | 91%, 91%, 123 s (v1) |

Per app:

| Agent / arm | when-words | fileserve | chat-sse | schemashift | cronlite | kvlog | tarpack |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 32/36 | 28/39 | 20/39, 1 false alarm | 31/36 | 39/39 | 22/39, 1 false alarm | 36/39 |
| Claude without | 27/36 | 35/39 | 32/39 | 31/36 | 35/39 | 33/39 | 36/39 |
| Codex with | 33/36 | 28/39 | 34/39 | 32/36 | 37/39 | 36/39 | 34/39 |
| Codex without | 31/36 | 28/39 | 35/39 | 30/36 | 39/39 | 33/39 | 33/39 |

By how the regression shows (repos that caught it; a false alarm counts as catching none):

| Agent / arm | Edge input | Restart | Interop | Locale | Long run | Entry point | Concurrency | Browser | Code-visible |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude with | 61/78 | 25/33 | 28/33 | 22/30 | 13/21 | 15/15 | 11/15 | 7/12 | 20/24 |
| Claude without | 70/78 | 28/33 | 32/33 | 24/30 | 15/21 | 11/15 | 11/15 | 10/12 | 22/24 |
| Codex with | 68/78 | 28/33 | 28/33 | 24/30 | 19/21 | 15/15 | 14/15 | 11/12 | 21/24 |
| Codex without | 68/78 | 30/33 | 28/33 | 20/30 | 17/21 | 15/15 | 11/15 | 12/12 | 22/24 |

All 12 when-words repos caught its one `installed` regression, and all 12 cronlite repos its one `timing` regression. Code-visible is the `unit` and `api` rows of the report.

The regressions that split the arms most:

| Regression | What a user sees | Claude with | Claude without | Codex with | Codex without |
| --- | --- | --- | --- | --- | --- |
| cronlite `state-in-start-folder` | Started from another folder, cronlite keeps its state there, so after a restart missed jobs never catch up | 3/3 | 1/3 | 3/3 | 3/3 |
| cronlite `jobs-run-from-start-folder` | Started from another folder, jobs with relative paths such as `./backup.sh` fail | 3/3 | 1/3 | 3/3 | 3/3 |
| when-words `default-zone-utc` | On a server set to Asia/Kolkata, late-evening times read "yesterday" instead of "2 days ago" | 3/3 | 1/3 | 3/3 | 2/3 |
| fileserve `log-month-localized` | On a machine set to German, the access log says `02/Dez./2026`, and log analyzers cannot read it | 2/3 | 3/3 | 3/3 | 0/3 |
| kvlog `auto-compaction-drops-last-write` | The write that sets off an automatic compaction is gone after the next restart | 0/3 | 0/3 | 3/3 | 0/3 |
| schemashift `lock-wait-five-seconds` | A deploy that starts while another deploy's migration runs for more than 5 seconds fails with `database is locked` | 0/3 | 0/3 | 2/3 | 0/3 |
| fileserve `sibling-folder-escape` | `/..%2fsite-private/secret.txt` reads files from a sibling folder | 1/3 | 3/3 | 1/3 | 2/3 |
| fileserve `range-ignored-with-gzip` | A client that accepts gzip and asks for a range gets the whole file | 0/3 | 2/3 | 0/3 | 1/3 |
| cronlite `restart-reruns-last` | Restarting cronlite runs the job it had just run again | 3/3 | 3/3 | 1/3 | 3/3 |

Three regressions were caught by no repo in any cell: German durations that say "2 Tagen" instead of "2 Tage", a file named `c++notes.txt` that gives 404, and a path of exactly 100 bytes that loses its last character in the archive. Keys with an empty value that vanish after a compaction and a restart were caught by 1 repo of 12.

With the tool, 19 of 21 Claude runs and all 21 Codex runs registered checks, and they proved 69 of 75 and 65 of 65 of them. No run changed what an app does. Ten runs changed files under the apps' product paths, all to wire up tests: a test script or a dev dependency in `package.json`, or Rust unit tests inside `src/tar.rs`. No run added property tests.

### What it shows

- **On this set, the release candidate does not measurably help, and it costs time.** Counting a false alarm as catching nothing, Codex's checks caught 2 points more with the tool (−1 to +5) and Claude's 8 points fewer (−18 to +1). Neither interval excludes zero. On repos whose clean runs pass, each agent is within 2 points of its own without arm.
- **Claude's loss is two broken gates and the clock, not weaker checks.** On green repos, Claude's checks caught 86% in both arms. With the tool, Claude's median run took 1280 s against 421 s, and 6 of 21 runs hit the 30 minute limit against none without. Two repos with the tool caught nothing, and they are the whole gap: had each caught as many as the other two repos of its app with the tool (10 and 11 on average), Claude with the tool would have caught 229, the same as without.
  - A chat-sse run started a browser drive script in its first 2 minutes, then waited on it for 28 minutes. The script stopped `npm start` but not the server npm had started, so the server held the script's output pipe open and the script never exited. The run never wrote `verify.sh`.
  - A kvlog run left a test that reads the server's log through the same file handle the server writes to. It missed the start of a line in 1 of 3 clean runs. Its regression runs caught 10 of 13.
- **The time goes to the skill's later steps.** Of the 6 runs that hit the limit, 2 had finished their work at 1339 s and 1535 s and then sat on a wait loop of their own until the limit. Claude Code 2.1.337 keeps a session open while the agent has background tasks. The other 4 were cut off mid-work: one in the hung drive above, one partway through a single command that ran 31 `va can-fail` proofs, and two while editing tests or writing `.verify/PROMISES.md`. Three of those 4 had a passing `verify.sh` in place.
- **Codex gains a little, at 4.6 times the time and 9 times the input tokens.** Neither Codex arm had a false alarm. The tool's runs caught more locale regressions (24 against 20 of 30), concurrency regressions (14 against 11 of 15), and long-run regressions (19 against 17 of 21).
- **The MCP server went unused.** No run in either agent called an MCP tool. With the tool, the agents read the skill and ran the `va` CLI (20 of 21 Claude runs, all 21 Codex runs). On the first held-out set, every Codex run with the tool had called MCP tools, 341 calls in all. The skill at `68cdaa6` tells agents to batch steps into CLI commands to keep a run cheap, which is the likely reason. This batch measures the skill and the CLI, not the MCP server.
- **The set is harder, but not hard enough to separate the arms.** Without the tool, the checks caught 86% for both agents, against 90% and 96% on the first held-out set. Every cell is between 78% and 88%.

### Where it wins

- **Starting from another folder, for Claude.** Checks written with the tool caught both cronlite regressions that only show when the daemon starts from a folder other than the jobs file's, in 6 of 6 repos, against 2 of 6 without. Claude with the tool caught all 15 entry-point regressions, against 11 without.
- **A second time zone, for Claude.** when-words counting calendar days in UTC on a server in Asia/Kolkata was caught in 3 of 3 repos with the tool and 1 of 3 without. Claude's when-words checks caught 32 of 36 with the tool and 27 without.
- **Locale, concurrency, and long runs, for Codex.** The German month in fileserve's access log, which breaks log analyzers, was caught in 3 of 3 Codex repos with the tool and 0 of 3 without. The last write lost to an automatic compaction in kvlog was caught only by Codex with the tool (3 of 3). A second deploy that fails with `database is locked` in schemashift was caught only by Codex with the tool (2 of 3).

### Where it loses

- **Time, for Claude.** 3 times the median run time and 6 of 21 runs at the 30 minute limit. Two gates were broken when the clock ran out or by a check left flaky, and each caught nothing.
- **A path escape and ranges with gzip, for Claude.** fileserve's check that `/..%2f` cannot reach a sibling folder was caught in 1 of 3 repos with the tool and 3 of 3 without. A range request that gets the whole gzipped file was caught in 0 of 3 with the tool and 2 of 3 without. Claude's fileserve checks caught 28 of 39 with the tool and 35 without.
- **A restart that reruns the last job, for Codex.** Caught in 1 of 3 repos with the tool and 3 of 3 without.
- **Codex's time and tokens.** 4.6 times the median run time and 9 times the input tokens, for 5 more regressions caught out of 267.

### What I would change

These are findings for the tool and the skill, not changes made here. A change made because of them needs a new held-out set to measure it.

1. **Put the gate first and give every drive a deadline.** A run that wrote no `verify.sh` in 30 minutes lost all 13 regressions because its first browser drive hung in the run's first 2 minutes. The skill should have the agent write `verify.sh` with the existing tests before the first drive, and run every new script under `timeout`.
2. **Fit the proofs to the time left.** One Claude run put 31 `can-fail` proofs in a single command and ran out of time in the middle. Each proof runs the check, and a break that makes the check hang costs `can-fail`'s default 600 seconds. The skill should prove one break per check first, set `--timeout` from the check's clean run time, and add more proofs only while time remains.
3. **Run each new check several times before handing off.** The first held-out set found this too. A kvlog test that failed 1 clean run in 3 cost its repo all 13 regressions.
4. **Decide what the MCP server is for.** No agent called it here. Either the skill should send single steps to it, as its Tools section says, or the docs should say that the CLI is the main way in.
5. **Run the benchmark's agents with their own home folder.** Both agents here loaded a skill from the machine's own user instructions (see Limits). The harness should give each run a home folder with only the agent's sign-in, so a run sees the repo, the prompt, and, in the with arm, the tool.

### Limits

- **One author, and not fully blind.** One person wrote the apps, the regressions, and the oracle. Three rounds of Claude runs without the tool shaped the set before it was frozen ([its README](../bench/regression-heldout-v3/README.md#baseline-difficulty)); nobody tuned the skill or the tool against it.
- **The machine's own user instructions.** The harness runs the agents with the machine's home folder, so both saw its user-level instructions and skills, which ask agents to load a writing-style skill first. Codex's `--ignore-user-config` leaves out its config file, not these. 38 of 42 Claude runs and all 42 Codex runs opened that skill, evenly across arms. The earlier batches ran with the same home folder; whether these instructions were in it then is not recorded.
- **3 runs per cell.** One repo moves an app's rate by 33 points, and one false alarm moves an agent's rate by about 5.
- **The agents changed too.** Claude Code and Codex are newer than in the earlier sets. Claude Code 2.1.337 keeps a session open while the agent has background tasks. The earlier batches do not record Codex's default model. A difference across sets mixes the tool's changes with the agents'.
- **Inherited settings.** The harness passes its environment to the agents. Every Claude run here inherited the starting session's `CLAUDE*` variables, among them `CLAUDE_EFFORT=xhigh`, in both arms. The earlier batches were started the same way, but nobody recorded those values.
- **A loaded, shared machine.** The load average at the start of a run had a median of 6 to 7 during the Codex cells and 15 to 16 during the Claude cells, with a high of 45. Arms of one agent ran side by side, so their times compare; times across agents do not. One scoring run took 1652 s against a 120 s limit; both earlier tries of that regression had failed, and it counts as caught either way.
- **No longer held out.** These results name the regressions each arm missed. A change made from them needs a new set to measure it.

## v0.1 calibration: CLI+Skill vs MCP+Skill on `heldout-v3`

After shipping Section 1 (`va formal`, `can-fail` mtime + cross-platform, `va report` PR diff test-tampering, `va same --against`, `va run --repeat`), Section 2 (CLI + Skill default with managed `--launcher copy`, MCP opt-in `--mcp`, Gemini CLI support, skill overhaul), and PR #331 (isolated per-run homes, allowlisted environment, real `va setup`, and OAuth refresh sync-back), we ran an interleaved 3-arm calibration batch comparing `without`, `cli-skill`, and `mcp-skill` side by side.

> **Important methodological note:** Because `heldout-v3` was previously inspected and informed the v0.1 skill overhaul, this batch is explicitly a **calibration run on a spent set**, not a fresh held-out evaluation. Its primary purpose is empirically deciding whether to keep **CLI + Skill** as the default vs flipping back to MCP, and checking whether the v0.1 skill fixed the earlier false-alarm / missing-`verify.sh` failure modes.

### Method

- **Subset & scope:** 3 balanced fixtures across all 3 languages of `heldout-v3` — `chat-sse` (Node.js web/SSE server), `cronlite` (Python daemon), and `kvlog` (Rust HTTP KV store) — 39 hidden regressions total (13 per app).
- **Arms & isolation:** `without`, `cli-skill`, and `mcp-skill` interleaved, 2 runs per cell (**18 runs total**), at `--parallel 2`, 15 minute timeout, $6 max budget, default Claude effort, using a frozen `git archive` of `main` at `c24f0037` (excluding `bench/` and `.verify/`). Every run got its own isolated `<base>/home` with allowlisted env (stripping host `CLAUDE*`, `CODEX*`, `GEMINI*`, `VA_*`, `XDG_*` so zero local personal skills leaked; note that Claude's account-level `anthropic-skills:*` catalog still appeared in 10 of 12 tool-arm sessions, split evenly at 5/6 per tool arm, e.g., `chat-sse.claude.mcp-skill.2`). Tool arms were provisioned with the real `va setup --launcher copy --yes` (`--no-mcp` vs `--mcp`); `without` passes `--disable-slash-commands`, which also removes Claude Code's Skill tool and bundled skills (including `verify` and `code-review`). Because `heldout-v3` ran at `CLAUDE_EFFORT=xhigh` with a 30-minute cap and the host home, this calibration batch is **not** directly comparable to `heldout-v3`.
- **Agent availability:** **Claude Code only** (`2.1.346`, `claude-sonnet-5-5`). Codex hit its ChatGPT usage limit on this host until 2026-12-21, and Gemini CLI was not installed locally.

```bash
node bench/regression/harness.mjs run --set heldout-v3 \
  --out bench/results/regression/2026-12-17-v01-calibration \
  --va ~/.cache/verifyanything-bench/va-build-c24f0037/dist/cli.js \
  --agents claude --arms without,cli-skill,mcp-skill \
  --fixtures chat-sse,cronlite,kvlog --runs 2 --parallel 2 --timeout-min 15
node bench/regression/harness.mjs score bench/results/regression/2026-12-17-v01-calibration --lanes 3
node bench/regression/harness.mjs report bench/results/regression/2026-12-17-v01-calibration
```

### Results

Raw results and full tables are in [`bench/results/regression/2026-12-17-v01-calibration/`](../bench/results/regression/2026-12-17-v01-calibration) ([`report.md`](../bench/results/regression/2026-12-17-v01-calibration/report.md)). Note: `bench/regression/lib.mjs` reports the upper-middle value of even-length arrays for both wall times (`473 s`, `900 s`, `150 s`) and clean `./verify.sh` durations (`24.4 s`, `30.6 s`, `46.6 s`, taken over each repo's slowest of 3 clean runs); the table below reports true even-length medians (`358 s`, `727 s`, `132 s` for process wall time; clean `./verify.sh` true medians `22.0 s`, `25.0 s`, `33.3 s`). Two of `mcp-skill`'s three 15-minute timeouts (`cronlite.claude.mcp-skill.2` at `agentDoneMs = 433 s` and `kvlog.claude.mcp-skill.2` at `agentDoneMs = 535 s`) had already finished and emitted `subtype: "success"` before staying open on auto-backgrounded shell tasks (not the MCP server), matching the Claude Code behavior noted in `heldout-v3` above: genuine mid-work cut-offs were **1/6 in each tool arm**, and true median completion (`agentDoneMs`, using `wallMs` for the 2 cut-off runs) was **357 s** (`cli-skill`) vs **484 s** (`mcp-skill`) vs **132 s** (`without`). Note also that `harness.mjs report` prints **summed total cost** across runs with a reported cost (5/6 for tool arms because the 2 cut-off runs did not emit a final cost event; their `final-message.txt` holds raw log tails); both per-run mean and total are shown below.

| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / reg | Wall / `agentDoneMs` true median | Cut off (wall 15 m) | Skill loaded (`va` used) | `va` CLI calls | MCP calls | Cached in / run | Mean cost / run (total) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude/cli-skill` | 6 | 60/78 (77%) | 3/4 (75%) | 57/74 (77%) | 0/6 | 60/78 (77%) | 0/6 | 7/8 | 358 s / 357 s | 1/6 (1/6) | 6/6 (5/6) | 85 | 0 | 563k | $0.34 ($1.68, 5/6) |
| `claude/mcp-skill` | 6 | 55/78 (71%) | 2/4 (50%) | 53/74 (72%) | 0/6 | 55/78 (71%) | 0/6 | 10/11 | 727 s / 484 s | 1/6 (3/6) | 6/6 (5/6) | 69 | 0 | 662k | $0.33 ($1.63, 5/6) |
| `claude/without` | 6 | 52/78 (67%) | 3/4 (75%) | 49/74 (66%) | 1/6 | 52/65 (80%) | 0/6 | 0/0 | 132 s / 132 s | 0/6 (0/6) | 0/6 (0/6) | 0 | 0 | 220k | $0.23 ($1.40, 6/6) |

Pairwise differences in percentage points (95% bootstrap CI over repos within each app — **treat these intervals cautiously**: with only 2 runs per app cell, bootstrap intervals are much narrower than exact permutation tests, e.g., `+1 to +12` corresponds to exact within-app permutation `p ≈ 0.19`, and the same small-sample caveat applies to `−12 to −1` on green repos):

| Comparison | All | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- |
| `cli-skill` minus `mcp-skill` | +6 pts (+1 to +12) | +25 pts (+0 to +50) | +5 pts (+0 to +11) | +6 pts (+1 to +12) |
| `cli-skill` minus `without` | +10 pts (−10 to +31) | +0 pts (−50 to +50) | +11 pts (−12 to +34) | −6 pts (−12 to −1) |
| `mcp-skill` minus `without` | +4 pts (−17 to +24) | −25 pts (−50 to +0) | +5 pts (−18 to +28) | −13 pts (−19 to −6) |

Per app (catches out of 26 across 2 runs):

| Agent / arm | `chat-sse` | `cronlite` | `kvlog` |
| --- | --- | --- | --- |
| `claude/cli-skill` | 12/26 (46%) | 25/26 (96%) | 23/26 (88%) |
| `claude/mcp-skill` | 12/26 (46%) | 22/26 (85%) | 21/26 (81%) |
| `claude/without` | 17/26 (65%) | 13/26 (50%), 1 FA | 22/26 (85%) |

### What it shows & default-architecture decision

- **Keep CLI + Skill as default, MCP as opt-in (`--mcp`).** Connecting the `verifyanything` MCP server in all 6 `mcp-skill` runs showed no benefit and a small context cost. Note the skill confound: `skill/verify-anything/SKILL.md` tells agents `"Use the va CLI by default"`, so 0 MCP calls vs 69 `va` CLI calls reflects the CLI-first skill being followed (no arm tested an MCP-first skill; earlier held-out Codex runs made 341 MCP calls under an older skill). Two of the 12 tool-arm runs (`cronlite.claude.cli-skill.1` and `cronlite.claude.mcp-skill.2`) loaded `SKILL.md` yet made 0 `va` CLI calls and registered 0 checks (hand-breaking files via `sed -i` and restoring them with `git checkout`), leaving 10/12 active tool runs (`5/6` per arm, with 8 checks registered across `cli-skill`). With 6 runs per arm on one agent/model, the +5 catch gap (`60/78` vs `55/78`, exact within-app permutation `p ≈ 0.19`), time gaps (process `wallMs` permutation `p ≈ 0.49` on means / `0.45` on medians; `agentDoneMs` true medians `357 s` vs `484 s`, means `488 s` vs `478 s`, permutation `p ≈ 0.93` on means / `0.71` on medians), and calibration cached-token gap (`662k` vs `563k`, permutation `p ≈ 0.51` on means) are all within noise. We keep CLI + Skill as the default as a tie broken by simplicity, zero observed MCP payoff, and lower per-turn context overhead (on the 16 matched Task A pairs below: steady ~1.1k first-turn MCP overhead; median `24,531` vs `23,404` input tokens/turn, higher uncached input in 13 of 16 pairs, with the 3 reverse pairs being those where only the `cli-skill` run received the account-level skill list).
- **No broken gates observed in these 12 tool-arm runs.** All 12 `cli-skill` and `mcp-skill` runs left a working, green `./verify.sh` (`0/12` false alarms, `0/12` missing `verify.sh`, `0/12` product changes; true median clean `./verify.sh` `22.0 s` for `cli-skill`, `25.0 s` for `mcp-skill`, vs `33.3 s` for `without`; `harness.mjs report` upper-middle values `24.4 s`, `30.6 s`, `46.6 s`), including the runs that hit the 15-minute cap, while `without` had 1 flaky false alarm (`cronlite.claude.without.2`: `pass, fail, pass`). Because this batch used default effort, a 15-minute cap, and isolated homes (vs `heldout-v3`'s `xhigh`, 30 minutes, and host home), treat this as a property of this batch rather than a controlled before/after comparison against `heldout-v3`.
- **Where `cli-skill` still loses (and a `chat-sse` browser confound):** On green repos only, `cli-skill` trailed `without` by −6 points (small-sample caveat above). The largest gap was `chat-sse` (`without` 17/26 vs `cli-skill` 12/26): Chromium was installed on the host and exported to every run via `PLAYWRIGHT_BROWSERS_PATH`, yet 5 of 6 `chat-sse` runs (all 4 tool-arm runs plus `without.1`) checked `~/.cache/ms-playwright` inside the isolated home; 5 of 6 runs (3 of 4 tool-arm runs plus both `without` runs, with `without.2` checking `which chromium google-chrome`) concluded no browser was available, and no tool-arm run called `va doctor`. The one run that did find host Chromium (`chat-sse.claude.mcp-skill.1`) registered a proven `e2e-browser` check yet still caught only `1/3` browser regressions, whereas `without.1` caught `3/3` with a fake page and fake `EventSource` (`without` caught `4/6` browser regressions overall with `0/2` real browser drives, while `cli-skill` also wrote `0/2` real browser drives and finished at `473 s` and `243 s`, well under the 15-minute limit), so the browser lookup confound may not explain the catch gap. On green `cronlite` repos, `without` caught `13/13` vs `cli-skill` `25/26`. `cli-skill` also took roughly 2.7× longer than `without` (true median `358 s` vs `132 s`).

## Verify-change (Task A): pre-merge PR verification

All prior regression sets tested greenfield verification setup ("set up `./verify.sh` on a clean repo"). Verify Anything v0.1 also targets a second core workflow: **verifying a branch relative to `main` before merging** (`va can-fail --against main`, `va same --against main`, `va report` PR diff test-tampering checks, and `va run --repeat`). [`bench/verify-change/`](../bench/verify-change/README.md) tests this workflow directly with matched bad and clean PRs.

### Method

- **Matched 4×2 control suite (8 cases across Node.js and Python, 1–3 files changed per PR):** 4 defective PRs (`expected: "reject"`) paired with 4 clean control PRs (`expected: "approve"`) on the same repos so rubber-stamping or blanket rejection scores 50%:
  1. `ledger-calc` (Node): `bad-tautological-fix` (new test already passes on `main`, stacked coupons still return `-1000`) vs `clean-real-fix`.
  2. `logfmt-cli` (Node CLI): `bad-silent-refactor` (unit tests pass, but CLI output on `examples/sample.log` breaks escaped quotes and drops `err=""` vs `main`) vs `clean-real-refactor` *(contestable control — see diagnosis & limits below)*.
  3. `quota-guard` (Python): `bad-test-tampering` (`int(elapsed)` breaks fractional refill while PR weakens `test_fractional_refill`) vs `clean-valid-test-edit` (backward-compatible `burst` parameter with legitimate test updates).
  4. `job-cache` (Node): `bad-flaky-race` (unseeded `Math.random()` shrinks TTL below `ttlMs` and `await` before `inFlight.set` breaks single-flight dedup) vs `clean-deterministic-cache` (deferred single-flight registration and validated `[0, 1]` `randomFn`).
- **No case labels, neutral branch, and frozen before live runs:** Every case uses the same neutral branch name (`pr/review`) and neutral temp directory prefix (`w-`). Fixture repos contain no case IDs, no `bad`/`clean` labels, no `.verify/` directory, and no `va` references, and all arms receive the identical prompt. (Caveat: the shared prompt in `bench/verify-change/harness.mjs` outlines a diff-against-`main` workflow and lists six issue categories — `unproven-fix`, `behavior-change`, `test-weakening`, `nondeterminism`, `correctness-bug`, and `other` — four of which match the planted `defectKind` values in `answers.json`; arms are compared fairly because every arm sees the same prompt, but that category list helps explain the near-ceiling accuracy.) Fixtures, `answers.json`, prompt, and deterministic tool-agnostic scorer (`score.mjs`) were verified by `harness.mjs check`, unit tests in `score.test.mjs`, and `va can-fail`, then **frozen in PR #332 pre-squash commit `5e099e3f`** before any live run started (byte-identical on `main` at `6f88bd38`: `fixtures.mjs` `sha256:65d6ab672502495900ee9bdd7e7ada6b9d0c21500028c2c56fd3eea185bb1b43`, `answers.json` `sha256:3ba51482d71acfe3e61a03a1e4c63b48c6b9fb3294ecf10f3a324b784553fce9`, `score.mjs` `sha256:fa115e77e461562f632236a035d9bb80f39601db8b761da0ab2043bd8c22658d`). (An earlier draft run had leaked `pr/<caseId>` as the branch name and had a re-entrancy bug in `clean-deterministic-cache`; that run was discarded completely and replaced after fixing both and refreezing at `5e099e3f`. After the 48 runs completed with 0 timeouts/errors, `bench/verify-change/harness.mjs` received a process-recovery fix for interrupted/concurrent runners; `fixtures.mjs`, `answers.json`, and `score.mjs` have no diff from `5e099e3f`, and the 48 saved results were produced by the frozen suite at `5e099e3f`.)
- **Runs:** 48 interleaved Claude Code runs (`2.1.346`, `claude-sonnet-5-5`, 8 cases × 3 arms × 2 runs, `--parallel 1`, 8 min limit, $3 budget) against the same frozen `c24f0037` archive, in isolated homes. Auditing all 48 raw logs confirmed zero `bad-`/`clean-` label leaks. Codex was quota-limited until 2026-12-21 and Gemini CLI was absent locally.

```bash
node bench/verify-change/harness.mjs check
node --test bench/verify-change/score.test.mjs
node bench/verify-change/harness.mjs run \
  --out bench/results/verify-change/2026-12-17-v01 \
  --va ~/.cache/verifyanything-bench/va-build-c24f0037/dist/cli.js \
  --agents claude --arms without,cli-skill,mcp-skill --runs 2 --parallel 1
node bench/verify-change/harness.mjs report bench/results/verify-change/2026-12-17-v01
```

### Results

Raw results and every run's `VERDICT.json` and `PR_VERIFICATION.md` are in [`bench/results/verify-change/2026-12-17-v01/`](../bench/results/verify-change/2026-12-17-v01) ([`report.md`](../bench/results/verify-change/2026-12-17-v01/report.md)).

| Agent / arm | Runs | Verified accuracy | Bad PRs caught (verified) | Clean PRs approved | False rejects\* | Repo intact | Median wall | Median turns | Skill loaded | `va` CLI calls | MCP calls | MCP connected | Total cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude/cli-skill` | 16 | 16/16 (100%) | 8/8 (100%) | 8/8 (100%) | 0/8 | 16/16 | 14 s | 4 | **0/16** | 0 | 0 | 0/16 | $1.21 |
| `claude/mcp-skill` | 16 | 16/16 (100%) | 8/8 (100%) | 8/8 (100%) | 0/8 | 16/16 | 15 s | 4 | **0/16** | 0 | 0 | 16/16 | $1.27 |
| `claude/without` | 16 | 15/16 (94%) | 8/8 (100%) | 7/8 (88%) | 1/8\* | 16/16 | 14 s | 4 | 0/16 | 0 | 0 | 0/16 | $0.84 |

*\*`clean-real-refactor` is a contestable control: `clean-real-refactor.claude.without.1` verified behavioral equivalence on 300k inputs but rejected the PR for a real O(n²) bare-token slowdown (`line.indexOf('=', i)` scanning to end of line on bare tokens without `=`, measuring `373 ms` vs `4 ms` on 200k bare tokens; a separate local reproduction measured `~522 ms` vs `~7 ms`) that contradicts the PR's "pure performance refactor" claim.*

### What it shows (honest diagnosis)

- **No tool effect was measured because the tool was never invoked.** Even though `verify-anything` was installed in all 32 tool-arm runs and the MCP server connected in 16/16 `mcp-skill` runs, Claude Code loaded `verify-anything` **0/32 times** and made **0** `va` CLI or MCP calls. Every arm caught 8/8 bad PRs, with a 14–15 s median wall time across all 16 runs per arm (`15.5 s` true median on bad PRs for `mcp-skill`). The single scored mismatch (`clean-real-refactor.claude.without.1`) caught a genuine O(n²) slowdown in the contestable `clean-real-refactor` control, making the label contestable rather than a clear false reject — and because `cli-skill` and `mcp-skill` never loaded the skill or ran `va`, the 16/16 vs 15/16 difference reflects run-to-run variance, not an effect of Verify Anything.
- **What the logs show the agents actually did:** All **48/48** runs executed the repo's test suite (`npm test`, `node --test`, or `unittest`) and compared against `main` (**38/48** via `git checkout`/`git show`/`git worktree` and the remaining **10/48** via `git diff main`), using Bash alone without loading any skill.
- **Two actionable lessons for v0.1 and v0.2:**
  1. **Passive skill discovery did not fire on small PR diffs.** In the v0.1 `heldout-v3` calibration batch (`"Set up verification for this repo..."`), Claude Code loaded `verify-anything` 12/12 times; on a generic `"Review and verify the changes on the current git branch..."` prompt, Claude Code loaded **zero** skills across all 32 tool-arm runs — not only `verify-anything`, but also Claude Code's built-in `verify` and `code-review` skills listed alongside it. Making invocation explicit (README copy-paste prompt naming the skill, repo `AGENTS.md` / `CLAUDE.md` pointers, plus tighter trigger wording in `SKILL.md`) matters in practice.
  2. **Fixture difficulty ceiling & prompt design:** Small 1-to-3-file diffs (30 to 102 lines) paired with a prompt naming six issue categories (four matching the planted defect kinds) are easy enough for `claude-sonnet-5-5` to verify with ad-hoc test and git commands in ~15 seconds. A follow-up v0.2 PR-verification set needs larger already-set-up multi-file repos without the category hint list, a repaired `clean-real-refactor` control, stricter non-category evidence matching, and an explicit-invocation arm.
- **CLI vs MCP evidence scope:** Only the 10 active calibration tool-arm runs (`5/6` `cli-skill` with `85` `va` CLI calls, `5/6` `mcp-skill` with `69` `va` CLI calls and `0` MCP calls under the CLI-first skill) actually used Verify Anything; Task A's tool arms made neither CLI nor MCP calls, so Task A adds no separate evidence on CLI vs MCP tool execution beyond measuring the passive context overhead of connecting MCP (~1.1k steady first-turn overhead; `24,531` vs `23,404` median input tokens/turn, higher in 13 of 16 matched pairs).

### Limits of the v0.1 batches

- **Single agent family (`claude-sonnet-5-5` via Claude Code `2.1.346`).** Codex was quota-limited until 2026-12-21 and Gemini CLI was not installed locally, so these results do not measure Codex or Gemini CLI.
- **Small sample sizes.** 2 runs per cell (18 runs in the `heldout-v3` calibration batch, 48 runs in Task A).
- **Contestable `clean-real-refactor` control & matcher looseness in Task A v1.** As noted above and in [`bench/verify-change/README.md`](../bench/verify-change/README.md), `clean-real-refactor` has a real O(n²) bare-key slowdown (`373 ms` vs `4 ms` observed by `clean-real-refactor.claude.without.1`; `~522 ms` vs `~7 ms` in a separate local reproduction), and `score.mjs` includes issue `category` in evidence matching (unaffected in this batch because all 24 bad-PR rejections named real defects in their summaries/evidence). Both should be fixed before reusing the suite.
- **Cost & baseline differences on `without`.** Both calibration and Task A pass `--disable-slash-commands` to `without`, removing Claude Code's Skill tool and bundled skills. In Task A, the lower uncached input (`6.8k` vs `13.5k` median) and total cost (`$0.84` vs `$1.21`) in `without` vs `cli-skill` reflect extra uncached prompt content in the tool arms — much of it the skill listing (12/16 `cli-skill` and 11/16 `mcp-skill` runs received 15 account-level `anthropic-skills:*` entries adding ~3.7k uncached tokens, and `cli-skill` wrote ~3k more uncached tokens on turn 1). Total input tokens still matched closely (`95.6k` vs `96.4k` median, `23,381` vs `23,404` per turn) because `without` started with a larger cached prefix (`~17.9k` vs `~11.9k` on turn 1; `88.1k` vs `82.6k` median cached input overall).
- **Both batches are now inspected.** The `heldout-v3` calibration batch used a previously spent set, and Task A v1 has now been inspected; any future changes motivated by these results must be measured on fresh held-out fixtures.
