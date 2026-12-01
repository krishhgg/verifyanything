# Benchmark

This page measures three things: how often `va survey` and `va plan` read a repo right, how fast they are on large repos, and whether an agent does better work with Verify Anything than without it. Every number comes from a script in `bench/` that you can rerun, and every raw result is in `bench/results/`.

The short version:

- After the fixes listed below, the survey picks the right primary surface for 38 of the 40 tuning repos and 11 of 12 repos it was never tuned on. The plan flags 84% of the lanes the labels call for (81% on the held-out repos), and about 19 in 20 lanes it flags are wanted.
- Formal hotspots are still the weakest output: about 4 in 10 point at the code a reviewer would model first.
- The survey and plan take 2 to 5 seconds and under 200 MB on vscode, TypeScript, kubernetes, and next.js.
- On six small repos with planted bugs, Claude Code and Codex found nearly every bug with or without Verify Anything. With it, they registered checks, proved fewer than a third of them, and took 1.6 to 2.7 times as long. The fixtures were too easy to show a difference in bug finding.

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
| Claude with | 60/60 | 54 | 23/54 | 12/12 | 396 s | 28 | $8.51 |
| Claude without | 60/60 | 49 | 0/0 | 12/12 | 249 s | 10 | $5.25 |
| Codex with | 59/60 | 8 | 5/40 | 12/12 | 167 s | 27 tool calls | 839k input tokens per run |
| Codex without | 60/60 | 10 | 0/0 | 12/12 | 62 s | 7 tool calls | 257k input tokens per run |

### What it shows

- **Bug finding did not change.** Both agents found almost all 30 planted bugs in every run, with or without the tool. These fixtures are too small and their bugs too visible to separate the arms. That is a limit of the fixtures, not evidence that the tool makes no difference; it is also not evidence that it does.
- **The tool costs time.** With it, Claude took 1.6 times the wall time and cost per run. Codex took 2.7 times the wall time and 3.3 times the input tokens. Agents spent the extra turns on the survey, the plan, repo rules, verify skills, and registering checks.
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
