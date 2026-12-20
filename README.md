# Verify Anything

Point your coding agent at any repo. It sets up the checks that prove a change works, runs them, and brings back proof for the PR.

To try project setup before release, [run the local build](#development). The following command connects your personal tools to the published version.

```bash
npx verifyanything setup
```

Tests passing is not proof when the agent wrote the tests too. Verify Anything gives your agent a repeatable verification method and composable CLI tools to build real checks, prove each check can fail, and attach evidence to a PR:

- a project-local **verify skill** that launches your real app and drives it the way a user does, with screenshots, video, or terminal transcripts as evidence;
- **deterministic replay** and **refactor diffing** (`va same`), so "it glitched once" becomes "frame 160, seed 2, here is the state" and refactors are checked against `main` by comparing normalized command output (and `--file` targets byte for byte);
- **property-based tests** and **reference vectors** for logic whose right answer lives outside the code;
- **formal checks** (`va formal` for TLA+/TLC via Java 11+ or Docker, plus Kani, Verus, and Lean) for the orderings nobody clicks through: retries, crashes, locks, money, privileged system calls;
- **fail-first proof** (`va can-fail`) for every check, with crash-safe byte-for-byte restore, because a check you have never seen fail proves nothing;
- a **PR evidence report** (`va report`) with check results, fail-first proofs, changed test and check files from the PR diff, screenshots, and an honest list of what was not verified.

It works on web apps, browser games, APIs, MCP servers, CLIs, desktop apps (Electron, Tauri, native macOS), mobile apps, and libraries, in any language.

## Quick start

### Connect your agent

With Node.js 20.12 or newer installed, open a new terminal (which starts in your home folder) and run:

```bash
npx verifyanything setup
```

Choose your agents (**Claude Code**, **Codex**, **Cursor**, **Gemini CLI**), review the exact changes, and approve. The agents setup finds on your computer start out selected: press Space to toggle a choice, then Enter. By default, setup installs the `verify-anything` skill (the method your agent follows) and a fixed per-user `va` CLI launcher so your agent can run `va` directly without adding MCP tools to every prompt. Pass `--mcp` (or answer Yes when prompted) if you also want the optional `verifyanything` MCP server registered. Setup backs up every config file it edits and changes nothing until you approve. Then restart your agent.

Open a repo and copy-paste one of these prompts (naming `verify-anything` explicitly helps your agent load the skill instead of falling back to ad-hoc checks):

**Set up verification for a repo:**

```text
Use the verify-anything skill to set up verification for this repo and show me the proof.
```

**Verify a change before opening or merging a PR:**

```text
Use the verify-anything skill to verify this change against main and write the PR evidence report.
```

**Check for stale checks after a batch of merges:**

```text
Use the verify-anything skill to check for verification drift and update stale checks.
```

### Set up verification for one project

`va setup` connects your personal tools. Run `va init --dry-run` in a Git project to see what a teammate would get after checkout. It shows the proposed additions without writing files, installing dependencies or running project code.

```sh
va init --dry-run --covers 'src/**'
va init --dry-run --prepare "Use Python 3.13 and install requirements-dev.txt." -- python -m unittest discover
```

The preview keeps an existing executable `verify.sh`. Otherwise it looks for an npm lockfile, a test script and test files. For other projects, pass the command after `--` and describe setup with `--prepare`. Review the script and its dependencies before running it. Never include credentials.

The proposed `./verify.sh` runs project commands without `va`. The preview also shows instructions in `AGENTS.md`, imports for `CLAUDE.md` and `GEMINI.md`, and a check in `.verify/checks.json`. Existing checks stay in place. Only name paths with `--covers` if the check exercises them. With no paths, the new check runs for every change and claims no specific files.

A preview cannot tell whether the check catches a bug. Try a realistic break and confirm that the command fails for the expected reason. Keep your current CI requirements in place.

Remove `--dry-run` to review the changes in a terminal. The default answer is no. For a script, repeat the same arguments with `--yes --plan <fingerprint>` using the fingerprint from `--dry-run --json`. A changed plan stops the install. `--yes` alone applies the current plan. Neither form runs your project.

```sh
va init --covers 'src/**'
./verify.sh
git status --short
```

Review the files and commit them with the executable bit on `verify.sh`. On Windows, use a POSIX shell and `git add --chmod=+x verify.sh`. Teammates can run the same checks without installing Verify Anything. Restart any sessions that already loaded the old instructions.

To undo the last setup in this checkout, run `va init --undo --dry-run`, then `va init --undo`. A later edit to any setup file stops the whole undo before it starts. That includes a new check or proof saved in `.verify/checks.json`. If undo stops, review the diff and preserve later work. An interrupted setup can be recovered with the same commands.

The checkout's Git directory holds a local undo record with paths, sizes, permissions, hashes and directory identities. It contains no file text. On macOS and Linux, undo allows Git to recreate files with different read and write permissions. It checks executable bits and keeps any tighter permissions on files it restores. If you collected evidence, the ignore rules protecting it stay in place. Undo changes working files only. It never edits Git history or the index.

### Run the same check on GitHub

Use `va init --dry-run --github` to preview an optional GitHub Actions workflow. It runs `./verify.sh` on pull requests and merge queue changes. It needs no global CLI, MCP server or project secrets. Keep your current CI checks.

```sh
va init --dry-run --github --node-version 24.19.0
va init --dry-run --github --python-version 3.13.15 --requirements requirements-dev.txt -- python -m unittest discover
```

The template supports locked npm projects and Python projects with exact package versions. For another stack, add `./verify.sh` to the job that already sets up your app. [Review the workflow and test the merge requirement](docs/github-checks.md) before relying on it. Setup leaves GitHub settings unchanged.

### Use it from the terminal (composable CLI)

Every tool the agent uses is a standalone CLI building block. Install globally to put `va` on your `PATH`, or run the launcher that `npx verifyanything setup` installed, by its full path (`~/.local/share/verifyanything/bin/va` on Linux — or `$XDG_DATA_HOME/verifyanything/bin/va` when `XDG_DATA_HOME` is set — `~/Library/Application Support/verifyanything/bin/va` on macOS, `%LOCALAPPDATA%\verifyanything\bin\va.cmd` on Windows):

```bash
npm install --global verifyanything
va survey            # what a user touches, how it runs, existing tests, risky code
va plan --write      # verification lanes with tools and steps, saved to .verify/PLAN.md
va doctor            # which tools each lane needs, and how to install the rest
```

Register a check and prove it can fail (with crash-safe byte-for-byte restore):

```bash
va checks add unit --lane unit --covers 'src/**' --sync -- npm test
va can-fail --check unit --edit src/leap.ts --find "year % 100 === 0" --replace "false" \
  --expect "century" --describe "the century rule is removed"
```

```text
can fail unit
  The check passes on the current code and fails when the century rule is removed. It can catch this break.
```

Prove a bug-fix test fails on the base branch, diff a refactor against `main`, check replay determinism, measure flakiness, and run TLA+ specs:

```bash
va can-fail --check unit --against main                         # prove new test fails on main
va same --against main -- node scripts/render-fixture.mjs       # diff refactor output vs main
va same --times 3 --match "hash (\w+)" -- npm run replay:node --also "npm run replay:chromium"
va run --check unit --repeat 5                                  # measure flakiness (fails if any attempt fails or disagrees)
va formal specs/                                                # run TLA+/TLC specs (Java 11+ or Docker)
```

For each change, start a fresh evidence run, run only the checks the change touches, attach proof, write the PR report (listing changed, deleted, or replaced test and check files against `main`), and gate drift in CI:

```bash
va new-run
va affected --run
va attach shots/checkout.png --label "Checkout with a coupon" --feature checkout-coupon
va report --base main --not-verified "Safari was not tested" --close
va drift --strict
```

`va affected --run` lists changed files outside the paths your checks name. A check with no paths always runs and leaves those gaps visible. If nothing matches, the command says so and exits successfully. Run the full project checks for any remaining paths. An empty registry fails both `va affected --run` and `va drift --strict`.

For a project that has committed its checks, try `va affected --strict --base main` to inspect a change. Add `--run` to run the selected commands. The MCP equivalent is `run_affected_checks` with `strict: true`.

Strict mode needs a shared Git history and at least one selected check. It stops before running commands if an ordinary changed file has no explicit match, a base check disappeared, or its command, settings or existing paths changed. Adding paths to a check that already names paths is fine. A runner that reports zero tests or a check that still reproduces a known bug also fails strict mode. If the output is truncated, reduce logging and try again. JSON lists the reasons in `issues`.

When a strict run executes commands and fails, the report records the reason under **Not verified**. For example, a command can pass while changing the list of checks. Rerun on stable files before relying on that result.

Keep the full project checks in CI. File lists can miss dependencies, and unchanged commands can run edited tests. Strict selection cannot establish that an assertion ran or authorize a merge.

On the first PR that adds a registry, run the project's checks directly. Strict mode needs the registry in the base branch first. It checks the staged version too, so inspect `git diff --cached .verify/checks.json` if the working copy looks right and selection still stops.

### Did this change cause the failure?

If a check fails, repeat it against the commit the branch started from. Pick a message specific to the failing assertion.

```sh
va can-fail --check calendar --against "$(git merge-base main HEAD)" --times 2 --expect "wrong year 1900"
```

This runs the check twice here, twice with the base's tracked product files, and once after restoring your files. It uses the installed dependencies throughout. JSON and MCP report `comparison.status`.

- `candidate-only` means the base passed. Investigate the change.
- `also-on-base` means both versions failed with the same exit code and matching diagnostic lines. Other failures may be new.
- `inconclusive` means the evidence was insufficient. For example, changing a test or the script the command runs can itself explain the failure. Untracked inputs or inconsistent results also make the comparison inconclusive.

All three leave the failure open. None grants a fail-first proof. Check scripts loaded indirectly, ignored files, external services and caches can still affect the result.

A run keeps results until it is closed, so starting each change with `va new-run` keeps another commit's results out of its report. To render attached images in a GitHub PR, `va publish` previews what it would push to a `verify-evidence/<run>` branch on `github.com`, and `va publish --yes --plan <fingerprint>` pushes that exact plan. Right after `va report --close`, it publishes the run you just closed.

`va --help` lists every command and flag. Every command except `va mcp` supports `--json`.

## How it works

1. **Survey.** Reads the repo and reports what a user touches, how it launches, which tests and verification already exist, the agent rule files, CI commands, and three kinds of hotspots: code with concurrency, retries, state machines, money, or privileges (formal candidates); code that reads random numbers or the clock (determinism candidates); and pure logic like parsers and math (property-test candidates). Every claim cites the file behind it, and guesses are marked as guesses.
2. **Plan.** Turns the survey into lanes, each with a verdict (`present`, `recommended`, `optional`, `skip`), the reason, the files, the tool choice, the steps, and the bar for done. It also drafts the `Verification` section for `AGENTS.md`.
3. **Build.** Your agent follows the skill to build a standalone `./verify.sh` (which never depends on `va`), repo rules, a project-local verify skill and feature map, and whatever deeper lanes fit. Every scripted check goes into `.verify/checks.json` with the files it covers.
4. **Prove.** `va can-fail` runs each check on the current code, plants a break (or checks out the base branch's product files with `--against`), confirms the check fails for the expected reason (`--expect`), and restores every file byte for byte.
5. **Report.** Run outputs, screenshots, and videos land in `.verify/runs/` (gitignored). `va report` renders PR-ready Markdown and, with `--base`, lists changed, deleted, or replaced test and check files, registry edits, and checks not re-proven. A fail-first result tells you which command caught the break. Check the runner output to confirm which tests actually ran. `va publish` optionally pushes approved evidence to a `verify-evidence/<run>` branch on `github.com`.
6. **Maintain.** Each check records the commit and file contents where it last matched the code. `va drift` (and `va drift --strict`) lists checks whose covered code changed since then or that lack a valid fail-first proof.

The repo, not the agent thread, carries what the next agent needs: `AGENTS.md`, `verify.sh`, `.agents/skills/verify-<app>/`, and `.verify/checks.json`. Open a fresh agent on the next task and it verifies the same way.

## Lanes

| If your code is | The plan reaches for | Because |
| --- | --- | --- |
| UI and app flows | A verify skill that drives the real app (Playwright, TesterArmy e2e, a PTY, XCUITest) | It uses the app like a user and saves evidence |
| A game or simulation | Seeded RNG, tick clock, per-frame state hash, a test harness page, named scenarios | Replays turn glitches into reproducible bug reports |
| Concurrency, retries, state machines, money logic | TLA+ model checking via `va formal` (Kani/Verus for Rust, CrossHair for Python) | The bugs live in orderings nobody clicks through |
| Parsers, math, dates, conversions | Property-based tests (fast-check, Hypothesis, proptest, rapid) | Thousands of generated inputs against one rule |
| Logic with an outside right answer | Reference docs with sources, and test vectors | The agent writes the code, not the expected values |
| Simple CRUD | Skip formal | Types, a few tests, and e2e are enough |
| Releases and system-changing apps | A clean VM, real-world checks, a written validation record, attestations | Some failures only show up on real machines |
| Coverage % | A hint, never a gate | It counts lines that ran, not behavior checked |

## What it changes

By default, after you review the plan and approve, `va setup` installs only:

- the `verify-anything` skill folder for each agent you select; and
- a fixed per-user `va` CLI launcher and versioned package copy inside your user data folder (`~/.local/share/verifyanything/` on Linux, `~/Library/Application Support/verifyanything/` on macOS, `%LOCALAPPDATA%\verifyanything\` on Windows).

Agent MCP configs are not touched unless you pass `--mcp` (or opt in interactively). Every edited config file is backed up first, user-owned files are never overwritten without `--force`, and `va uninstall` removes what setup added and restores saved backups when nothing else in a config changed (or use `va uninstall --no-mcp` / `va uninstall --no-skill` to remove only one). Nothing ever runs `npx` inside a repo (which would trust the repo's `.npmrc`).

For the full details on Node path pinning across version managers (Homebrew, fnm, nvm, Volta, asdf, mise), backup and uninstall behavior, manual MCP setup for other agents, sandbox and Windows details, secret masking, and `va publish` privacy rules, see [docs/security.md](https://github.com/krishhgg/verifyanything/blob/main/docs/security.md).

## Known limits

Verify Anything is v0.1. Here is what our benchmarks and tests actually show today:

- **Bug-catch rate vs time:** On held-out apps, agents caught similar shares of bugs with and without Verify Anything on clean-passing repos (within 2 points), while on the harder held-out set Claude caught 78% with the tool vs 86% without because two tool-arm runs produced false alarms or no gate, and runs took roughly 0.9× to 4.6× as long depending on the agent and repo. Our latest CLI-vs-MCP and PR-review batches ran on Claude Code only because Codex hit its usage limit and Gemini CLI was not installed on the benchmark machine. Full data and methods: [docs/benchmark.md](https://github.com/krishhgg/verifyanything/blob/main/docs/benchmark.md).
- **Automatic skill loading:** On generic PR-review prompts that did not name the skill (measured before the latest `SKILL.md` description update), Claude Code loaded no skill at all (including its built-in `verify` and `code-review` skills) in any of 32 runs. Name `verify-anything` in your prompt or link it from `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`.
- **Platforms and sandboxes:** Full test suites run in CI on Linux and macOS, with real-agent checks (Claude Code, Codex, Cursor, and Gemini CLI) and TLA+ model checking on Linux CI. On Windows, the core CLI, setup, `can-fail`, reports, and drift run in Windows CI (`main` and manual dispatch), while Unix-only tests — including `can-fail` kill-recovery crash tests (`canfail-crash.test.ts`), POSIX signal/permission tests, and git hook tests — are skipped on `win32`. Sandboxed agent environments such as Codex's `workspace-write` are handled too, though `va can-fail` still needs write access to the project files it temporarily edits. Technical details: [docs/security.md](https://github.com/krishhgg/verifyanything/blob/main/docs/security.md).
- **Publishing evidence:** `va publish` supports `github.com` repositories only. On other git hosts, attach the files from `.verify/runs/<run>/` by hand.

## FAQ

<details>
<summary><strong>Which agents work with it?</strong></summary>

`va setup` configures **Claude Code**, **Codex**, **Cursor**, and **Gemini CLI**. Other agents that read `~/.agents/skills` can be set up with `npx verifyanything@latest setup --yes` from your home folder, and any MCP-capable agent can connect directly using Node and the CLI script by full path. See [docs/security.md](https://github.com/krishhgg/verifyanything/blob/main/docs/security.md) for the exact config snippet and environment overrides (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`).

</details>

<details>
<summary><strong>How does it relate to pstack and TesterArmy e2e?</strong></summary>

The method follows Lauren Tan's [pstack](https://github.com/cursor/plugins/tree/main/pstack) verification skills (`/create-verification-skill`, `/create-formal-verification-skill`, and their maintenance loops) and TesterArmy's [e2e](https://github.com/e2e-inc/e2e) framework. If you have those installed, the skill uses them for the lanes they cover. Verify Anything adds the parts around them: a repo survey and lane plan, a check registry with covered files, crash-safe fail-first runs, determinism and refactor comparison (`va same`), TLA+/TLC runner (`va formal`), drift tracking, and the PR evidence report.

</details>

<details>
<summary><strong>Do I need Java, Lean, or Playwright installed?</strong></summary>

Only for the lanes you use. `va doctor` shows what each lane needs and how to install it. The survey, plan, check registry, fail-first runs, determinism checks, drift, and reports need only Node.js and git. `va formal` runs TLA+/TLC with either Java 11+ or Docker.

</details>

<details>
<summary><strong>Does anything leave my machine? What about Node upgrades and backups?</strong></summary>

Verify Anything sends no telemetry and runs locally, except when you run `va formal` (which downloads SHA-256-verified `tla2tools.jar` v1.7.4 and pulls Docker `eclipse-temurin:21-jre` if Java 11+ is absent, unless `--no-download` is passed) or `va publish --yes --plan <fingerprint>` (which pushes only the files you review and confirm to `github.com`). Command logs stay local. See [docs/security.md](https://github.com/krishhgg/verifyanything/blob/main/docs/security.md) for secret masking rules, backup and uninstall behavior, and how setup handles Node version managers.

</details>

## Development

From a trusted checkout of this branch, install the versions in the lockfile and build once.

```bash
npm ci
npm run build
node dist/cli.js --help
```

To preview project setup without installing a global command, stay in this checkout and point the CLI at your project.

```sh
node dist/cli.js init --repo /path/to/project --dry-run
```

For commands with relative file arguments, switch to your project and run `node /path/to/verifyanything/dist/cli.js` in place of `va`. Run `npm test` in the Verify Anything checkout to test the tool itself. Run `node dist/cli.js setup` there to connect your personal tools to this checkout.

## Credits

The verification method draws on Lauren Tan's pstack (MIT) and TesterArmy's e2e (Apache-2.0). The setup experience is modeled on [REA](https://github.com/morluto/rea). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
