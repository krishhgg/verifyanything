---
name: verify-anything
description: Set up and run verification for any repository and bring back proof. Starts with one command that runs every check and a real end-to-end drive of the app's own entry point, green within minutes, then adds run-time, determinism, property, and formal checks as time allows, proves each check can fail, and writes the PR evidence with screenshots, video, and transcripts. Use when asked to verify a repo or a change, set up e2e, testing, or formal verification, prove a change works, attach proof to a PR, or check whether existing verification still matches the code.
---

# Verify Anything

Your job is to leave this repo able to catch the next change that breaks what users rely on, and to prove its own changes. Tests passing is not proof when the agent also wrote the tests. Proof is the real app doing the right thing on the real user path, checks that were seen failing on broken code, and an honest list of what was not checked.

Write everything you generate for the next agent, who will read it cold, mid-task, with no memory of this session. The repo carries what it needs to know; the thread does not.

## Tools

The `verifyanything` MCP server and the `va` CLI do the same things. Use the MCP tools for single steps when they are connected, and the CLI where [Keep the run cheap](#keep-the-run-cheap) says. Run the CLI the first way that works:

- From the repo root, `va <command>`, when `va` is installed (`npm install --global verifyanything`).
- From the repo root, the copy setup installed, with Node: `node <copy>/dist/cli.js <command>`. The copy is the version folder in `~/.local/share/verifyanything/` on Linux (`$XDG_DATA_HOME/verifyanything/` when that is set), `~/Library/Application Support/verifyanything/` on macOS, or `%LOCALAPPDATA%\verifyanything\` on Windows. When the MCP server is connected, its instructions give the exact command.
- From your home folder, npx, with the repo and every file given by absolute path: `(cd ~ && npx -y verifyanything@latest --repo <repo root> <command>)`. `--repo` goes before the command, so it never lands after a `--`.

Never run `npx verifyanything` inside a repo. npx reads the repo's `.npmrc`, which can name the registry, and so the code, that runs. On Windows, Command Prompt runs a program from the current folder before PATH, so a repo could ship its own `va.cmd` or `node.exe`: use PowerShell, or give Node by its full path, such as `"C:\Program Files\nodejs\node.exe"`.

### Keep the run cheap

Every tool call sends the whole conversation again, so a run costs more with each call and with each long result it reads.

- **Read little.** On the fast path, read this file and the repo. Open a reference only when you start its lane, and read only the section linked.
- **Use the CLI's short output for survey, plan, and doctor.** `va plan --write` prints a summary of about 2,000 characters and saves the full plan to `.verify/PLAN.md`. `plan_verification` returns a summary too, and all 16,000 characters only with `detail: "full"`.
- **Do repeated steps in one shell command.** Register the checks in one command, run their proofs in the next (`va can-fail ... && va can-fail ...`), and attach the evidence and write the report in a third. One MCP call per proof costs one turn each.
- **Wait for a batch in the foreground.** Give the shell command a timeout above the batch's total, about three runs of the check per proof. A batch started in the background and checked on costs a call per look. If the shell hands back control early, wait in long steps (`sleep 120`) and read only the last lines.
- **Keep long output out.** Pipe tests and builds through `tail -n 40` with `pipefail` on, so a failure still exits non-zero (`set -o pipefail; npm test 2>&1 | tail -n 40`), and read a failure's own lines.
- **Report once,** at the end, after the last change.

| Need | MCP tool | CLI |
| --- | --- | --- |
| What is this repo, how does it run, where is the risky code | `survey_repo` | `va survey` |
| Which verification lanes fit, with tools and steps | `plan_verification` | `va plan --write` |
| Which tools are installed for each lane | `doctor` | `va doctor` |
| Save a check every later agent can run | `register_check` | `va checks add <id> --lane <lane> --covers <glob> -- <cmd>` |
| Run a check and keep its output | `run_check` | `va run --check <id>` |
| Run the checks a change touches | `run_affected_checks` | `va affected --run` |
| Prove a check can fail | `check_can_fail` | `va can-fail --check <id> --edit <file> --find <text> --replace <text> --expect <regex> --describe <text>` |
| Put files back after a cut-off can-fail | `restore_interrupted_break` | `va restore` |
| Prove runs repeat exactly | `check_determinism` | `va same` |
| Start a fresh evidence run for a change | `new_evidence_run` | `va new-run` |
| Keep a screenshot, video, or transcript | `record_artifact` | `va attach <file> --label <text> --proves <text>` |
| Record a gap or a finding | `record_note` | `va note` |
| Keep a check that shows a bug until it is fixed | `register_check` with `reproduces` | `va checks add <id> --reproduces "<finding>" ...` |
| PR-ready Markdown of everything above, and close the run | `evidence_report` with `close: true` | `va report --not-verified <text>... --close` |
| Make images render in a PR (pushes a branch to a github.com remote; show the plan, then confirm with its fingerprint) | `publish_evidence` | `va publish`, then `va publish --yes --plan <fingerprint>` |
| Checks whose code changed since they were confirmed | `verification_drift` | `va drift` |

Evidence lands in `.verify/runs/<run>/`, which is gitignored. Save screenshots and captures outside the repo, in a temp folder; `attach` copies them into the run. The check registry `.verify/checks.json`, the plan `.verify/PLAN.md`, and the promise table `.verify/PROMISES.md` are meant to be committed. Never capture a screen that shows a token, a password, or a session cookie: va masks credentials in text, but not in images. Before you publish, or attach a log that may hold a secret, read [references/evidence.md](references/evidence.md).

If the tools are missing entirely, tell the person to run `npx verifyanything setup` in a new terminal, which starts in their home folder, and then restart the agent. Carry on with the CLI meanwhile, as above.

## Choose the workflow

- "Set up verification", "make this repo verifiable", "add e2e / formal / property tests": follow **Set up**.
- "Verify this change", "prove it works", "open the PR with proof": follow [references/verify-change.md](references/verify-change.md).
- "Is the verification still right", after merges or refactors, or on a schedule: follow [references/maintain.md](references/maintain.md).
- A named lane only ("model-check the retry logic", "add a verify skill"): read the plan for that lane and its reference, then do that lane end to end.

## Set up

Each step below leaves a gate that runs and passes. Work in order, so that if you are stopped at any point, what you leave behind still works.

### 1. Start the clock

Run `date` and write down the time. If the person gave a time budget, use it. If not, hand off a first pass within 30 minutes; the person can ask for more lanes after. Run `date` again after each step.

- The budget is a limit, not a target, but a gate built in five minutes usually leaves promises unchecked. Keep deepening (step 4) until every row of the promise table names an assertion and the break that proved it, or two thirds of the budget is gone.
- Two thirds of the budget gone (20 minutes of 30): stop adding checks. Finish the one you are on, then go to **Hand off**.
- A check that will not go green in a few more minutes: take it out of the gate, and list it as not verified.

### 2. Fast path: a green gate in the first 10 minutes

1. **Learn how it runs.** Read the README, the package scripts or Makefile, and the existing tests. Run `va survey` (or `survey_repo`); it takes seconds. Install, then run the existing tests. If the checkout does not install, or the tests fail on untouched code, fix that or report it precisely before you build on it: checks built on a broken base teach wrong steps.
2. **One entry point.** Create `./verify.sh` at the repo root, or use the name the person or the repo already uses (`npm run verify`, `make verify`). It runs every check in order and exits non-zero when any fails:

   ```bash
   #!/usr/bin/env bash
   set -euo pipefail
   cd "$(dirname "$0")"
   npm test
   node e2e/smoke.mjs
   ```

   Make it executable (`chmod +x verify.sh`). Each line is a registered check's command, and each registered check has a line. Call the commands directly, never through `va`: the gate runs in CI and on fresh clones, where `va` is often not installed. A repro check runs through a small wrapper (step 5).
3. **One real drive of the app's entry point.** Script the main thing a user does, started the way the README says, with default settings: no `PORT`, no test flags, no seeded shortcuts. Drive the real page, the real binary, or the real server. Wait until it is ready, do the action, check what the user sees and the side effect, and stop what you started. Add it to `verify.sh`. See [The first drive](references/e2e.md#the-first-drive).
   - **A web UI?** If users reach a feature through a page, the drive is a real browser drive, even when an HTTP API sits behind the page. It loads the page, does the main action, and checks the main control with the bundled on-screen helper: copy [scripts/onscreen.mjs](scripts/onscreen.mjs) into the repo unchanged and call `expectOnScreen` and `pressOnScreen`. An API drive alone does not finish this step, and a README that says "no dependencies" is no reason to skip the browser: [A web UI gets a browser drive](references/e2e.md#a-web-ui-gets-a-browser-drive).
   - **Users install it?** If the repo ships a package (a `bin` or published entry point in `package.json`, `[project.scripts]` in `pyproject.toml`, a Go `main` package the README tells users to `go install`), the drive runs the installed copy: pack it, install it into a fresh prefix or venv, and run the installed command from outside the checkout. Tests run from the checkout pass on a package that leaves out a file. Keep this drive to the install and one example, since it packs and installs on every run. Recipes for npm, pip, pipx, and go: [Installed the way users get it](references/e2e.md#installed-the-way-users-get-it). Listing the install as `not covered` does not finish this step.
4. **Register both and run the gate.** Register each command with its lane, the `covers` globs for the code it is about, and one sentence of `proves`, in one shell command (`va checks add ... && va checks add ...`) or with `register_check`. Run `./verify.sh` and see it pass.

You now have a gate. Everything after this proves it and makes it catch more.

### 3. Prove each check once

Prove the fast-path checks now, and each later check as soon as it joins the gate. A check counts after you have seen it fail. `check_can_fail` (`va can-fail`) is the only way to get that proof. It plants the break in the real repo, runs the check, and puts every touched file back byte for byte, even after a crash or a kill. Never plant a break by hand, in product code or anywhere else: a session cut off mid-proof leaves the hand-made break in the product, and the gate fails for everyone after you.

- **One proof per check here.** Pick the one realistic break that matters most for it: a handler that no longer saves, a boundary off by one, a seed ignored. The promise table (step 4) then adds one proof per promise. Each proof costs the check's run time at least twice, so do not run more breaks than that. A mutation tool finds more, faster, when you want them: [references/mutation.md](references/mutation.md).
- **Say why it must fail.** Pass `expect`, a regular expression for the failure the check exists to report: an assertion message, a property name, an invariant. A break that crashes the code at load then comes back `wrong-reason` instead of counting.
- **Repeat what can flake.** Pass `times: 3` for e2e checks and anything that touches time, the network, or threads. Every unbroken run must pass and every broken run must fail, or the verdict is `flaky`.
- **Budget the run.** A proof takes about the check's run time × (2 × `times` + 1). Give the shell command a timeout longer than that. If a can-fail command is cut off anyway, run `restore_interrupted_break` (`va restore`) before anything else. If it lists a file it left as it is (it changed while the break was on disk), show the person the file and its backup, and call it again with `resolve: "original"` or `"keep"` (`va restore --original` or `--keep`) as they choose.
- **One proof at a time.** Check runs refuse while a proof runs, and `register_check` refuses while its break is on disk, each with "A can-fail run ...". Wait for the proof, then run them again.
- **Cheap checks first.** When time runs short, register the rest and list them as not seen failing.

### 4. Deepen, most valuable first

Run `va plan --write`, and read in `.verify/PLAN.md` only the lanes you will do. The plan is built from static signals: open the files it cites before you trust a verdict, and drop a lane whose evidence is noise. Run `va doctor` only when a lane needs a tool you do not have. Then add lanes in this order, skipping any that do not apply:

1. **Every promise users rely on, each proved by its own break.** Write the promise table, `.verify/PROMISES.md`, before you add checks. It has one row for each thing the README, the docs, or the UI's own text tells a user: each command, field, limit, default, error, number format, and guarantee, including what is lost on purpose. A check that covers ten promises and was proved with one break says nothing about the other nine, so each row gets its own proof:
   1. **Name the wrong rule.** For each promise, write down the plausible wrong rule a later change could slip in: accent folding dropped, `<` for `<=` at a limit, rounding per line instead of once, the machine's time zone or locale instead of the stated one, the first match instead of all.
   2. **Pick inputs only the promised rule passes.** A README example is a starting point, not the test. Check whether something else also makes it pass: another field that holds the same text (a search for `muller` that also matches the email `muller@example.com`), a default, a value the wrong rule happens to share. Then add an input where the promised rule and the wrong rule give different answers (`jurgen muller` finds Jürgen Müller, and no email holds it), and assert the exact result. For a number a user reads, compute the expected value in the test from the README's rule ([references/e2e.md](references/e2e.md#numbers-the-page-shows)).
   3. **Prove the row.** Run `check_can_fail` with the wrong rule planted in the code that keeps the promise, and `expect` set to that row's assertion. Write the break in the row. A row whose break did not fail its check has no assertion yet.

   ```markdown
   | Promise | Stated in | Check | Assertion | Break that proved it |
   | --- | --- | --- | --- | --- |
   | Search ignores accents | README, Search | promises | `test/promises.test.js`: `jurgen muller` finds Jürgen Müller; no email holds it | `src/search.js` compares without folding accents |
   | Tax is 7.25% of the subtotal, rounded half up once | README, Money | e2e-checkout | `e2e/checkout.mjs`: tax reads `$0.69` for a cart where rounding per line gives `$0.68` | `src/cart.js` rounds each line |
   | Checkout shows on a 360 px phone with a full cart | README, Checkout | e2e-checkout | `e2e/checkout.mjs`: `expectOnScreen(checkout)` with 12 lines in the cart | the cart's `max-height` hides its overflow |
   | Orders are lost on restart | README | not covered | no restart in the gate | none |
   ```

   Keep the row proofs fast. Put the row assertions in one test file, such as `test/promises.test.js`, registered as its own check, `promises`, and run in `verify.sh`, and prove each row against that check. A proof runs its check three times: a one-second check keeps thirty proofs under two minutes, while a full suite or an install check can take ten times as long. Use the browser drive only for rows that only the page shows. Run the proofs for several rows in one shell command with the CLI (`va can-fail --check promises ... && va can-fail --check promises ...`), which costs one tool call instead of one per row. When time runs short, prove the rows users would miss most, and mark the rest `not proved`.
2. **Run-time behavior** that a unit test cannot see: a restart after every kind of write, with a new item made after it ([recipe](references/e2e.md#restart-and-persistence)), a fresh install, the controls a user needs actually on screen at desktop and phone widths, concurrent requests, error paths through the real server or binary, behavior as time passes. See [references/e2e.md](references/e2e.md#run-time-behavior). Check the controls on screen with the bundled on-screen helper, never `toBeVisible()`: Playwright scrolls boxes a person cannot scroll, so `toBeVisible()` passes on a button the layout clips away.
3. **Determinism** for simulations, replays, and anything seeded: [references/determinism.md](references/determinism.md).
4. **Property tests and reference vectors** for parsers, money, dates, and math: [references/property.md](references/property.md).
5. **Formal models** for retries, locks, leases, and money under crashes: [references/formal.md](references/formal.md). A model takes the longest, so start one only with time left.

For each lane: write the check, add it to `verify.sh`, register it, run `./verify.sh`, and prove it (step 3). Named scenarios and release validation (captures, clean VMs, attestations) are for projects that ship binaries or need visual baselines: [references/scenarios-and-release.md](references/scenarios-and-release.md).

### 5. Found defects become repro checks

When a check you wrote fails on the current code because the product is wrong, keep the finding and keep the gate green. A red gate stops catching anything, because every later change fails it too.

1. Move the failing test into its own file or command, outside the main test command, so the main suite stays green. Keep it to the one assertion that shows the bug.
2. `register_check` it with `reproduces` set to the finding in one sentence, and `expect` set to the failure that shows the bug.
3. `check_can_fail` with a candidate fix as the break: an edit that fixes the bug, restored afterwards. The verdict must be `reproduces`.
4. Add it to `verify.sh` through this wrapper, with the check's own command and its `expect`. The gate passes while the bug reproduces, and fails when the command passes (the bug looks fixed) or fails without the bug's message. Write `expect` as a plain phrase, since `grep -E` and JavaScript must read it the same way.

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

   `va run --check <id>` also runs a repro check and keeps its output as evidence, but it needs `va`. Like the wrapper, it fails once the bug looks fixed. Use it yourself in this session, through `run_check` or the CLI as **Tools** says, including the installed copy's full path. Never write that path into `verify.sh`: it exists only on this machine.
5. Report the finding in the hand-off, with the input and the output in the code's own words. Do not fix product code during setup unless the person asks.

Never leave a failing check in the gate, and never weaken one until it passes.

### 6. Hand off

Start by 25 minutes of 30, or the same share of another budget.

1. **The gate is green.** Run `./verify.sh` twice. Both must pass. A check that passes once and fails once is flaky: fix the cause or take it out of the gate and report it. Then `git status`: product files show only changes you meant.
2. **Repo rules.** Add a Verification section to `AGENTS.md` from the plan's `rulesSection`, keeping only commands that exist, with `./verify.sh` first. A line that runs `va` says how to install it and that `./verify.sh` needs no `va`. If the team uses Claude Code and there is no `CLAUDE.md`, add one containing `@AGENTS.md`. See [references/repo-rules.md](references/repo-rules.md).
3. **The verify skill.** Write down how to launch, drive, and observe the app as `.agents/skills/verify-<app>/`, from what the first drive taught you. With little time left, write Launch, Drive, and Cleanup and say the rest is missing. See [Write the verify skill](references/e2e.md#write-the-verify-skill).
4. **The promise table.** `.verify/PROMISES.md` exists and is current: every check it names is registered and runs in `verify.sh`, every assertion it cites is in the file it names, and every row with an assertion names the break that proved it. `record_artifact` it with the label "Promise table", so the evidence report carries it.
5. **Evidence.** `evidence_report` with `notVerified` filled in (every lane you skipped, every check not seen failing, every entry point you did not drive, and each `not covered` promise as `Promise not covered: <promise>`) and `close: true`, so the next task starts a fresh run.
6. **Tell the person** what landed (files and checks, and which were seen failing), how many promises have an assertion proved by its own break out of how many the table lists, what each lane found, and what remains. Do not commit or push unless asked. If the work stays uncommitted, give them the commands to run after they commit it: `va checks sync <id>` for each check. A check synced before its own files were committed reads `needs-review` in `va drift` once they are.

## Verify a change

Follow [references/verify-change.md](references/verify-change.md): `new_evidence_run` before anything else, run the affected checks, drive the changed feature, prove each new test fails without the change (`againstRef` for a bug fix), and `evidence_report` with `close: true`. Publish evidence only after the person approves the plan's fingerprint.

## Maintain

Checks rot when code changes under them. A stale formal check keeps passing while it describes code that no longer exists, and that pass looks like proof. Follow [references/maintain.md](references/maintain.md): run `verification_drift`, read every change to covered code since each sync commit, update the verification from the code (never from the result), rerun, re-prove with `check_can_fail`, and only then `sync_check`. Keep verification edits in their own change, separate from product fixes, and never edit product code during a maintenance pass.

## The proof bar

- A check counts only after you have seen it fail on a broken version of the code. "A check that you have never seen fail proves nothing." (pstack)
- `check_can_fail` is the way to get that proof, and it is meant to edit product files. Its byte-for-byte restore is model-checked with TLC, proved with TLAPS, and tested by killing it at every step. Run it on the real repo, never on a copy and never as your own copy-and-break script: the proof is recorded in the repo's `.verify/checks.json`, so a proof made anywhere else never reaches it.
- It must fail for the reason it claims. A break that stops the code from compiling, loading, or finishing proves only that the check runs. Set `expect`; a broken run whose output does not match comes back `wrong-reason`, and so does a crash or timeout it recognizes. When a verdict surprises you, read the broken run's output (`broken.tail`, or `va can-fail --json`), and pick a break that leaves the code running and changes only the behavior.
- Never delete, skip, or loosen an existing test or check to get a pass, and never special-case the code to satisfy one test. If a test is wrong, say why in its own commit, and prove the changed test again with `check_can_fail`.
- Exercise the real user path. Internal setters, test-only endpoints, and mocks of things the product does not isolate do not count. When the safe path is a dry run or test mode, observe what it actually skips instead of trusting its name.
- Check against something the agent did not write: a spec, test vectors, a standard library oracle, a recorded baseline, a reference doc with source links.
- Findings stay findings. When the current code breaks a property, report it with the counterexample in the code's own words, and pin it as a repro check (Set up, step 5). Do not weaken the check, the model, or the journey until it passes.
- A repro check's verdicts: `reproduces` means it fails now and passes with the fix; `does-not-reproduce` means it passes now; `fix-fails` means the fix, or the check, is wrong. Once it passes, clear `reproduces` (an empty string) and prove it again as a regular check.
- Say what is verified, under which bounds and assumptions, and what is not. A pass covers the examples, bound, or model it ran, never the whole system.
- Coverage percentage is a hint, never a gate. It counts lines that ran, not behavior that something checked.
- Evidence survives cleanup. Kill only processes you started, never by name.

## Other skills

If these are installed, they cover a lane in more depth, and you can use them for it: pstack's `/create-verification-skill`, `/maintain-verification-skill`, `/create-formal-verification-skill`, `/maintain-formal-verification-skill`, and `/statechart` (reads TLC results as the shortest path in plain words, and draws statecharts), and the `e2e` skill and its `create-verification-skill` from TesterArmy for web and mobile apps. Whatever they generate, register the resulting commands with `register_check`, add them to the gate, and prove them with `check_can_fail`, so the repo's registry stays the single list of what verifies this code.

## Report back

End with a short summary the person can act on:

- What now exists in the repo (paths), the gate command, and which checks are registered, with fail-first status for each.
- The promise table: how many promises have an assertion proved by its own break, and each one that does not.
- What each lane found, in plain words. Counterexamples as numbered steps in the code's terms.
- The evidence report path, or the Markdown itself when a PR body is the goal.
- What was not verified, and the next lane worth doing.
