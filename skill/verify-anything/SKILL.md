---
name: verify-anything
description: Set up and run verification for any repository and bring back proof. Starts with one command that runs every check and a real end-to-end drive of the app's own entry point, green within minutes, then adds run-time, determinism, property, and formal checks as time allows, proves each check can fail, and writes the PR evidence with screenshots, video, and transcripts. Use when asked to verify a repo or a change, set up e2e, testing, or formal verification, prove a change works, attach proof to a PR, or check whether existing verification still matches the code.
---

# Verify Anything

Leave this repo able to catch the next change that breaks what users rely on, and prove its own changes. Tests passing is not proof when the agent wrote the tests. Proof is the real app working on the real user path, checks seen failing on broken code, and an honest list of gaps. Write for the next agent reading cold; the repo carries what it needs, not the thread.

## Tools

Use the `va` CLI by default (if the optional `verifyanything` MCP server is connected, its tools call the same core). Run `va` the first way that works:

- Setup's managed launcher by full path (preferred — avoids PATH lookup and stale/repo binaries): read `"launcher"` from `.verifyanything.json` next to this `SKILL.md` (defaults: `~/.local/share/verifyanything/bin/va`, `~/Library/Application Support/verifyanything/bin/va` — quote `"$HOME/Library/Application Support/verifyanything/bin/va"`, `%LOCALAPPDATA%\verifyanything\bin\va.cmd`). On PowerShell, run `& "<node>" "<script>" <cmd>` from `.verifyanything.json` so `<=`/`|` bypass `cmd.exe`.
- `va <command>` from the repo root if globally on PATH.
- From your home folder (give repo and every file by absolute path; `--edit`/`--patch`/`--file`/`attach` resolve against cwd): `(cd ~ && npx -y verifyanything@latest --repo <repo root> <command>)` (`--repo` before the command).

Never run `npx verifyanything` inside a repo (reads its `.npmrc`). Avoid `cmd.exe` on Windows (searches `.` before PATH). If `va` is missing, tell the person to run `npx verifyanything setup` in a new terminal (their home folder), and continue with the CLI meanwhile.

### Keep the run cheap

Every tool call resends the conversation:

- **Read little.** On the fast path, read this file and the repo. Open a reference only when you start its lane, and only the linked section.
- **Read short summaries.** `va plan --write` prints a summary (~2,000 chars) and writes `.verify/PLAN.md`. Prefer `va survey` and `va doctor` over big JSON dumps.
- **Batch in one shell command.** Register checks together, batch proofs (`va can-fail ... && va can-fail ...`), and attach + report together.
- **Wait for a batch in the foreground.** Set timeout above batch time (~3 runs per proof). A batch started in the background and checked on costs a call per look.
- **Truncate noisy runs & stay portable.** Pipe long suites through `tail -n 40` with `pipefail` (`set -o pipefail; npm test 2>&1 | tail -n 40`). Use `va run --timeout <sec> -- <cmd>` instead of GNU `timeout` (missing on macOS).
- **Report once,** after the last change.

| Need | CLI | MCP tool |
| --- | --- | --- |
| Survey / plan / doctor | `va survey` / `va plan --write` / `va doctor` | `survey_repo` / `plan_verification` / `doctor` |
| List, add, remove, or sync check | `va checks` / `va checks add <id> --lane <l> --covers <g> [--bounds <t>] [--reproduces <bug>] -- <cmd>` / `rm\|sync` | `list_checks` / `register_check` / `remove_check` / `sync_check` |
| Run check or affected checks | `va run --check <id> [--repeat N] [--timeout N]` / `va affected --run` | `run_check` / `run_affected_checks` |
| Prove fail-first (or recover) | `va can-fail --check <id> --edit\|--patch\|--against ... --expect <re>` / `va restore` | `check_can_fail` / `restore_interrupted_break` |
| Determinism or refactor diff | `va same [--times 3] [--against <ref>] -- <cmd>` | `check_determinism` |
| Run TLA+ / TLC specs | `va formal [path]...` (Java 11+ or Docker) | — |
| Fresh run, attach, note | `va new-run` / `va attach <f> --label <t> --proves <t>` / `va note <t>` | `new_evidence_run` / `record_artifact` / `record_note` |
| PR report & GitHub publish | `va report [--base <ref>] --not-verified <t>... --close` / `va publish [--yes --plan <fp>]` | `evidence_report` / `publish_evidence` |
| Check drift or unproven checks | `va drift [--strict]` | `verification_drift` |

Evidence lands in gitignored `.verify/runs/<run>/`; save captures in a temp folder before `va attach`. `.verify/checks.json`, `.verify/PLAN.md`, and `.verify/PROMISES.md` are meant to be tracked in git (commit only when asked). Never capture tokens, passwords, or cookies in images; read [references/evidence.md](references/evidence.md) before attaching logs or publishing.

## Workflows

- **Set up verification / add lanes:** **Set up** below.
- **Verify a change / open a PR with proof:** [references/verify-change.md](references/verify-change.md).
- **Maintain after merges or refactors:** [references/maintain.md](references/maintain.md).
- **One named lane:** read that lane in `.verify/PLAN.md` and its reference, then finish it end to end.

## Set up

Work in order so a green gate survives if stopped early.

### 1. Start the clock

Run `date` and note the time. Use the person's budget, or hand off within 30 minutes. At two thirds gone (20 of 30 minutes), finish the current check and go to **Hand off**. Drop checks that will not go green quickly and list them as not verified.

### 2. Fast path: a green gate in the first 10 minutes

1. **Learn how it runs.** Read README, scripts/Makefile, and tests. Run `va survey`. Install and run existing tests; if untouched code fails, fix or report it first.
2. **One entry point.** Create executable `./verify.sh` (or use the repo's verify script) calling each check directly, exiting non-zero on failure. Never call `va` in `verify.sh` so CI and fresh clones need no `va`:

   ```bash
   #!/usr/bin/env bash
   set -euo pipefail
   cd "$(dirname "$0")"
   npm test
   node e2e/smoke.mjs
   ```

3. **One real drive of the entry point.** Start the app the README's way with defaults (no `PORT` or test flags), wait until ready, do the main action, verify visible output and side effects, and stop what you started ([references/e2e.md#the-first-drive](references/e2e.md#the-first-drive)). Add it to `verify.sh`.
   - **A web UI?** Use a real browser drive, even when an HTTP API sits behind the page. Copy [scripts/onscreen.mjs](scripts/onscreen.mjs) unchanged and check key controls with `expectOnScreen` and `pressOnScreen`. An API drive alone does not finish this step, and "no dependencies" is no reason to skip the browser ([references/e2e.md#a-web-ui-gets-a-browser-drive](references/e2e.md#a-web-ui-gets-a-browser-drive)).
   - **Users install it?** For a `bin`, published entry point, `[project.scripts]`, or `go install`, the drive runs the installed copy: pack it, install it into a fresh prefix or venv, and run it outside the checkout ([references/e2e.md#installed-the-way-users-get-it](references/e2e.md#installed-the-way-users-get-it)). Marking it `not covered` does not finish this step.
4. **Register and run.** Batch `va checks add` for both checks with lane, `--covers`, and `--proves`, then run `./verify.sh`.

### 3. Prove each check once

A check counts only after `va can-fail` sees it fail on broken code (crash-safe byte-for-byte restore). Never plant breaks by hand.

- **One realistic break per check here.** Pass `--expect <regex>` with an assertion-specific failure message (timeouts, plus recognized crashes when `--expect` is omitted or unmatched, return `wrong-reason`), and `--times 3` for e2e, timed, or concurrent checks.
- **Measure flakiness.** Run `va run --check <id> --repeat 5` on new or suspect checks (a pass after retry is not evidence).
- **One proof at a time.** Set timeout above run time × (2 × `times` + 1). If cut off, run `va restore` first (ask before `--original` or `--keep` if a file changed mid-break).

### 4. Deepen, most valuable first

Run `va plan --write`, open only the lanes you will do in `.verify/PLAN.md`, and check cited files before trusting verdicts. Run `va doctor` only if a lane lacks a tool. Add lanes in order:

1. **Every promise users rely on, each proved by its own break.** Write `.verify/PROMISES.md` starting with the **top 3–5 user-facing promises** in the first pass (or all if ≤ 5; mark the rest `not covered` / `not proved`). For each covered row: name the wrong rule, pick inputs only the promised rule passes (not only the README's example), put assertions in a fast `promises` check, and prove each row with `va can-fail --check promises ... --expect <row assertion>` batched in one shell command. Template & example: [references/promises.md](references/promises.md).
2. **Run-time behavior:** restart after create/edit/delete + new ID uniqueness, fresh clone/empty state, on-screen controls at desktop & phone widths (`expectOnScreen`, never `toBeVisible()`), concurrency, and error paths ([references/e2e.md#run-time-behavior](references/e2e.md#run-time-behavior)).
3. **Determinism & refactor diffing:** seeded replays with `va same`, differential refactor checks with `va same --against <ref>` ([references/determinism.md](references/determinism.md)).
4. **Property, stateful, and mutation tests:** generated inputs, stateful models, reference vectors ([references/property.md](references/property.md)), and mutation testing on changed code only ([references/mutation.md](references/mutation.md)).
5. **Formal models:** TLA+ / TLC via `va formal` interactively (Java 11+ or Docker, seeded-bug `\* expect: violation <Name|temporal>` configs; call a repo-owned TLC command in `verify.sh` and register with `--bounds`), or Kani / Verus / loom for Rust ([references/formal.md](references/formal.md)). Start only with time left.

For each check: add to `verify.sh`, register, run `./verify.sh`, and prove with `va can-fail`. Visual baselines / binary releases: [references/scenarios-and-release.md](references/scenarios-and-release.md).

### 5. Found defects become repro checks

When a check fails because the product is wrong, keep the finding and keep the gate green:

1. Move the failing assertion into its own command outside the main suite.
2. Register with `va checks add <id> --reproduces "<finding>" --expect "<plain phrase>" ...` and prove with `va can-fail` using a candidate fix (verdict: `reproduces`).
3. Run it in `verify.sh` through this wrapper (never `va run`):

   ```bash
   # repro <id> <expect> <command...>: passes while the bug reproduces.
   repro() {
     local id=$1 expect=$2 out
     shift 2
     if out=$("$@" 2>&1); then
       echo "$id passes now, so the bug looks fixed. Clear reproduces, prove it again, and call its command directly." >&2
       return 1
     fi
     if ! grep -Eq -- "$expect" <<<"$out"; then
       printf '%s\n' "$out" >&2
       echo "$id failed, but its output does not match /$expect/, so this is not the bug." >&2
       return 1
     fi
     echo "$id: the bug still reproduces"
   }
   repro leap-1900 '1900 is not a leap year' node --test test/repro/leap-1900.test.js
   ```

4. Report input and actual output. Do not fix product code during setup unless asked.

### 6. Hand off

Start by 25 of 30 minutes (or same share of another budget):

1. **Green gate & fresh evidence.** Run `./verify.sh` twice (drop/report flakes). After the last edit to tests or `verify.sh`, rerun affected checks and any invalidated proofs via `va` so evidence matches final files (or list stale proofs in `--not-verified`). Check `git status`.
2. **Repo rules.** Add `## Verification` to `AGENTS.md` from `.verify/PLAN.md` (`./verify.sh` first, real commands only); add `CLAUDE.md` (and `GEMINI.md` if used) containing `@AGENTS.md` when missing ([references/repo-rules.md](references/repo-rules.md)).
3. **Verify skill.** Write `.agents/skills/verify-<app>/` from the first drive ([references/e2e.md#write-the-verify-skill](references/e2e.md#write-the-verify-skill)).
4. **Promise table.** Confirm every check in `.verify/PROMISES.md` is registered and in `verify.sh`, and every row with an assertion names the break that proved it. Run `va attach .verify/PROMISES.md --label "Promise table"`.
5. **Evidence.** Run `va report --not-verified ... --close` (skipped lanes, unproven checks, undriven entry points, and each `Promise not covered: <promise>`).
6. **Report back.** State what landed, fail-first status per check, how many promises have an assertion proved by its own break out of how many the table lists, findings, and what remains. Do not commit or push unless asked; give `va checks sync <id>` to run after commit.

## Verify a change

Follow [references/verify-change.md](references/verify-change.md): `va new-run`, `va affected --run`, drive the changed feature and `va attach` proof, `va can-fail --against <base>` for bug fixes (`va same --against <base>` for refactors), and `va report --base <base> --close`. Publish images only after the person approves the `va publish` plan fingerprint.

## Maintain

Follow [references/maintain.md](references/maintain.md): `va drift`, read changes to covered files since sync, update checks from code (never results), rerun, re-prove with `va can-fail`, and `va checks sync <id>`. Never edit product code during maintenance.

## The proof bar

- **Fail-first required:** a check counts only after `va can-fail` sees it fail on the real repo (never a copy or hand edit) for the reason it claims (`--expect`).
- **Never weaken or skip tests:** never delete, skip, or loosen an existing check to pass, and never special-case product code to satisfy one test. If a test is wrong, explain why in its own commit and re-prove with `va can-fail`.
- **Real user path & outside oracle:** no shortcuts or unjustified mocks; when the safe path is a dry run or test mode, observe what it actually skips instead of trusting its name. Check against specs, reference vectors, or independent computation, never values copied from the implementation.
- **Findings stay findings:** report bugs with counterexamples in code terms and pin as repro checks; clear `reproduces` and re-prove once fixed.
- **Honest scope:** state bounds, assumptions, and gaps. Coverage percentage is a hint, never a gate. Evidence survives cleanup; kill only PIDs you started.
