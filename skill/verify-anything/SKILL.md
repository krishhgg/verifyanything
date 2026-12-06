---
name: verify-anything
description: Set up and run verification for any repository and bring back proof. Starts with one command that runs every check and a real end-to-end drive of the app's own entry point, green within minutes, then adds run-time, determinism, property, and formal checks as time allows, proves each check can fail, and writes the PR evidence with screenshots, video, and transcripts. Use when asked to verify a repo or a change, set up e2e, testing, or formal verification, prove a change works, attach proof to a PR, or check whether existing verification still matches the code.
---

# Verify Anything

Your job is to leave this repo able to catch the next change that breaks what users rely on, and to prove its own changes. Tests passing is not proof when the agent also wrote the tests. Proof is the real app doing the right thing on the real user path, checks that were seen failing on broken code, and an honest list of what was not checked.

Write everything you generate for the next agent, who will read it cold, mid-task, with no memory of this session. The repo carries what it needs to know; the thread does not.

## Tools

The `verifyanything` MCP server and the `va` CLI do the same things. Use the MCP tools when they are connected. Otherwise run the CLI the first way that works:

- From the repo root, `va <command>`, when `va` is installed (`npm install --global verifyanything`).
- From the repo root, the copy setup installed, with Node: `node <copy>/dist/cli.js <command>`. The copy is the version folder in `~/.local/share/verifyanything/` on Linux (`$XDG_DATA_HOME/verifyanything/` when that is set), `~/Library/Application Support/verifyanything/` on macOS, or `%LOCALAPPDATA%\verifyanything\` on Windows. When the MCP server is connected, its instructions give the exact command.
- From your home folder, npx, with the repo and every file given by absolute path: `(cd ~ && npx -y verifyanything@latest --repo <repo root> <command>)`. `--repo` goes before the command, so it never lands after a `--`.

Never run `npx verifyanything` inside a repo. npx reads the repo's `.npmrc`, which can name the registry, and so the code, that runs. On Windows, Command Prompt runs a program from the current folder before PATH, so a repo could ship its own `va.cmd` or `node.exe`: use PowerShell, or give Node by its full path, such as `"C:\Program Files\nodejs\node.exe"`.

| Need | MCP tool | CLI |
| --- | --- | --- |
| What is this repo, how does it run, where is the risky code | `survey_repo` | `va survey` |
| Which verification lanes fit, with tools and steps | `plan_verification` | `va plan --write` |
| Which tools are installed for each lane | `doctor` | `va doctor` |
| Save a check every later agent can run | `register_check` | `va checks add <id> --lane <lane> --covers <glob> -- <cmd>` |
| Run a check and keep its output | `run_check` | `va run --check <id>` |
| Run the checks a change touches | `run_affected_checks` | `va affected --run` |
| Prove a check can fail | `check_can_fail` | `va can-fail` |
| Put files back after a cut-off can-fail | `restore_interrupted_break` | `va restore` |
| Prove runs repeat exactly | `check_determinism` | `va same` |
| Start a fresh evidence run for a change | `new_evidence_run` | `va new-run` |
| Keep a screenshot, video, or transcript | `record_artifact` | `va attach` |
| Record a gap or a finding | `record_note` | `va note` |
| Keep a check that shows a bug until it is fixed | `register_check` with `reproduces` | `va checks add <id> --reproduces "<finding>" ...` |
| PR-ready Markdown of everything above, and close the run | `evidence_report` with `close: true` | `va report --close` |
| Make images render in a PR (pushes a branch to a github.com remote; show the plan, then confirm with its fingerprint) | `publish_evidence` | `va publish`, then `va publish --yes --plan <fingerprint>` |
| Checks whose code changed since they were confirmed | `verification_drift` | `va drift` |

Evidence lands in `.verify/runs/<run>/`, which is gitignored. Save screenshots and captures outside the repo, in a temp folder; `attach` copies them into the run. Anything else you save under `.verify/` is not gitignored. The check registry `.verify/checks.json`, the plan `.verify/PLAN.md`, and the promise table `.verify/PROMISES.md` are meant to be committed.

If the tools are missing entirely, tell the person to run `npx verifyanything setup` in a new terminal, which starts in their home folder, and then restart the agent. Carry on with the CLI meanwhile, as above.

## Evidence and secrets

Evidence can be pushed to GitHub, so `record_artifact` keeps only what it can mask or what a person can check by eye:

- **Images and video** are kept as they are. va cannot read text in them, so never capture a screen that shows a token, a password, or a session cookie.
- **Text** is kept with credentials replaced by `***`: the value after a secret name (in `NAME=value`, JSON, YAML, `=>` pairs, and the lists and objects under such a name), Authorization and Cookie headers, password flags such as `-p` and `--password`, URL passwords, private keys, and tokens with a known prefix. The name, the quotes, and the rest of the line stay. Masking covers common formats, not every one.
- **Refused:** credential files (`.env` files and their backups, keys, kubeconfig, sign-in files, HAR files, a browser's saved session) and data va cannot mask: archives (a Playwright trace is a zip), databases, packet captures, PDFs, and other binary files. Keep a trace on this machine for debugging, and attach screenshots, video, or a text file with the lines that show the result.

The `publish_evidence` plan says what va masked in each artifact and lists in `unmasked` every one it would push with nothing masked. Look at each of those yourself before you show the plan, and tell the person what it shows.

## Choose the workflow

- "Set up verification", "make this repo verifiable", "add e2e / formal / property tests": follow **Set up**.
- "Verify this change", "prove it works", "open the PR with proof": follow **Verify a change**.
- "Is the verification still right", after merges or refactors, or on a schedule: follow **Maintain**.
- A named lane only ("model-check the retry logic", "add a verify skill"): read the plan for that lane and its reference, then do that lane end to end.

## Set up

Each step below leaves a gate that runs and passes. Work in order, so that if you are stopped at any point, what you leave behind still works.

### 1. Start the clock

Run `date` and write down the time. If the person gave a time budget, use it. If not, hand off a first pass within 30 minutes; the person can ask for more lanes after. Run `date` again after each step.

- The budget is a limit, not a target, but a gate built in five minutes usually leaves promises unchecked. Keep deepening (step 4) until every row of the promise table names an assertion, or two thirds of the budget is gone.
- Two thirds of the budget gone (20 minutes of 30): stop adding checks. Finish the one you are on, then go to **Hand off**.
- A check that will not go green in a few more minutes: take it out of the gate, and list it as not verified.

### 2. Fast path: a green gate in the first 10 minutes

1. **Learn how it runs.** Read the README, the package scripts or Makefile, and the existing tests. Call `survey_repo`; it takes seconds. Install, then run the existing tests. If the checkout does not install, or the tests fail on untouched code, fix that or report it precisely before you build on it: checks built on a broken base teach wrong steps.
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
4. **Register both and run the gate.** `register_check` each command with its lane, the `covers` globs for the code it is about, and one sentence of `proves`. Run `./verify.sh` and see it pass.

You now have a gate. Everything after this proves it and makes it catch more.

### 3. Prove each check once

Prove the fast-path checks now, and each later check as soon as it joins the gate. A check counts after you have seen it fail. `check_can_fail` (`va can-fail`) is the only way to get that proof. It plants the break in the real repo, runs the check, and puts every touched file back byte for byte, even after a crash or a kill. Never plant a break by hand, in product code or anywhere else: a session cut off mid-proof leaves the hand-made break in the product, and the gate fails for everyone after you.

- **One proof per check here.** Pick the one realistic break that matters most for it: a handler that no longer saves, a boundary off by one, a seed ignored. The promise table (step 4) then adds one proof per promise. Each proof costs the check's run time at least twice, so do not run more breaks than that. A mutation tool finds more, faster, when you want them: [references/mutation.md](references/mutation.md).
- **Say why it must fail.** Pass `expect`, a regular expression for the failure the check exists to report: an assertion message, a property name, an invariant. A break that crashes the code at load then comes back `wrong-reason` instead of counting.
- **Repeat what can flake.** Pass `times: 3` for e2e checks and anything that touches time, the network, or threads. Every unbroken run must pass and every broken run must fail, or the verdict is `flaky`.
- **Budget the run.** A proof takes about the check's run time × (2 × `times` + 1): after the restore, the unbroken side runs once more, and a check that fails there because an earlier run left state behind comes back `flaky`. Give the shell command a timeout longer than that, or run it in the background. If a can-fail command is cut off anyway, run `restore_interrupted_break` (`va restore`) before anything else. If it lists a file it left as it is (it changed while the break was on disk), show the person the file and its backup, and call it again with `resolve: "original"` or `"keep"` (`va restore --original` or `--keep`) as they choose.
- **Proofs and check runs take turns.** `check_can_fail` waits for the check runs already going in the repo (`run_check`, `run_affected_checks`, `check_determinism`, and their `va` commands) before it reads a file, and those refuse while a proof runs. `register_check` refuses only while the proof's break is on disk. When one refuses with "A can-fail run ...", wait for the proof to finish, then run it again.
- **Cheap checks first.** When time runs short, register the rest and list them as not seen failing.

### 4. Deepen, most valuable first

Call `plan_verification` with `write: true`. It is built from static signals: open the files it cites before you trust a verdict, and drop a lane whose evidence is noise. Run `doctor` and install only what the lanes you will do need. Then add lanes in this order, skipping any that do not apply:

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
2. **Run-time behavior** that a unit test cannot see: a restart after every kind of write, with a new item made after it ([recipe](references/e2e.md#restart-and-persistence)), a fresh install, the controls a user needs actually on screen at desktop and phone widths, concurrent requests, error paths through the real server or binary, behavior as time passes. See [references/e2e.md](references/e2e.md#run-time-behavior). For the controls on screen, copy the bundled [scripts/onscreen.mjs](scripts/onscreen.mjs) into the repo unchanged and use it. Playwright scrolls boxes a person cannot scroll, so `toBeVisible()` and a hit test you write yourself both pass on a button the layout clips away.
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

   `va run --check <id>` also runs a repro check and keeps its output as evidence, but it needs `va`, and it only warns when the bug looks fixed. Use it yourself in this session, through `run_check` or the CLI as **Tools** says, including the installed copy's full path. Never write that path into `verify.sh`: it exists only on this machine.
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

1. **Start a clean run.** Call `new_evidence_run` (`va new-run`) before you run anything for this change. A run keeps results until it is closed, so without this the report mixes this change's results with earlier ones. Run the checks on the code as it will be committed. Each result is filed under the code its command started on. The table shows each check's latest result on the code checked out now. The lines under the header name any result recorded on another commit, with uncommitted changes, or before the uncommitted files changed; rerun those before you cite them.
2. `run_affected_checks` (pass `base` if the base branch is not main). Every failure is either fixed or reported; never weakened to pass.
3. Drive the changed feature through the repo's verify skill (`.agents/skills/verify-<app>/SKILL.md`; a `verify-*-formal` skill is a formal model, not this one). Exercise the real user path, capture the action and the resulting state, and check side effects (files, rows, messages). `record_artifact` each screenshot, video, or transcript with the feature id and one sentence on what it shows. If the repo has no verify skill, build one first ([Write the verify skill](references/e2e.md#write-the-verify-skill)) or say plainly that the change was not driven. If the change adds, changes, or removes something a user is told, update its row in `.verify/PROMISES.md` and the assertion with it, and prove the row again with its break.
4. For each new or changed test, `check_can_fail`. For a bug fix, use `againstRef` with the base branch: the new test must fail on the old code and pass on the new. `againstRef` puts back only tracked files, so commit or stage the fix first; the result lists untracked files it left alone. It keeps tests, and dependency and test-runner files such as package.json and lockfiles, as they are now, and names those it kept. If the fix itself is in one of them, pass `keep` with your own globs. That one line ("the new tests fail on main") is the strongest proof a PR can carry. If the repo has a mutation tool and the change adds unit or property tests, also run it on the changed files and sort every survivor ([references/mutation.md](references/mutation.md)).
5. If the change touched code that a formal or determinism check covers, rerun that check, and if the change altered what the model describes, update the model from the code (see [references/formal.md](references/formal.md)) before you trust a pass.
6. `evidence_report` with `notVerified` listing every path you did not drive and every platform you did not run on, and `close: true` (`va report --close`), so the next change starts a fresh run. Put its Markdown in the PR body.
7. Images in a PR need a URL. Offer `publish_evidence`, which pushes a separate `verify-evidence/<run>` branch. Call it without `confirm` first: it returns the plan, with the remote, the branch, every artifact and the file it came from, the artifacts it would push with nothing masked (`unmasked`), and a `fingerprint`. Right after step 6's close, it publishes the run you just closed, until the new run has evidence; check the plan's `runId`, and pass `runId` (`va publish --run <id>`) for any other run. Show the person that plan, and name each artifact in `unmasked` with what it shows. Only after they agree, call it again with `confirm: true` and that `fingerprint`; if the evidence changed since, nothing is pushed. From the CLI, `va publish` prints the plan and `va publish --yes --plan <fingerprint>` pushes it. Publishing works only with a github.com remote. For any other host, attach the files in `.verify/runs/<run>/` to the PR by hand.

## Maintain

Checks rot when code changes under them. A stale formal check keeps passing while it describes code that no longer exists, and that pass looks like proof. Follow [references/maintain.md](references/maintain.md): run `verification_drift`, read every change to covered code since each sync commit, update the verification from the code (never from the result), rerun, re-prove with `check_can_fail`, and only then `sync_check`. Keep verification edits in their own change, separate from product fixes, and never edit product code during a maintenance pass.

## The proof bar

- A check counts only after you have seen it fail on a broken version of the code. "A check that you have never seen fail proves nothing." (pstack)
- `check_can_fail` is the way to get that proof, and it is meant to edit product files. Its byte-for-byte restore is model-checked with TLC and proved with TLAPS, real runs are checked against the model, and tests kill it at every step. Run it on the real repo, not on a copy in a temp directory, and do not write your own copy-and-break script: the proof is recorded in the repo's `.verify/checks.json`, so a proof made anywhere else never reaches it, and the check still reads "never seen failing". The tool warns when the repo looks like a scratch copy (under a temp directory, no git remote).
- It must fail for the reason it claims. A break that stops the code from compiling, loading, or finishing (a syntax error, a missing import, a hang until the timeout) proves only that the check runs. Set `expect` on the check or on the proof; a broken run whose output does not match comes back `wrong-reason`. Without `expect`, a broken run that crashed in a way `check_can_fail` recognizes, or that timed out, comes back `wrong-reason` with the cause in `crash`, and records no proof. It cannot recognize every crash. Read the broken run's output: `broken.tail` in the MCP result, or `broken.tail` and `broken.stdout` (the saved output, relative to `.verify/runs/<run>/`) in `va can-fail --json`. The plain CLI prints the tail only for `wrong-reason` and recognized crashes. If the failure is not the one the check is for, pick a break that leaves the code running and changes only the behavior.
- Never delete, skip, or loosen an existing test or check to get a pass, and never special-case the code to satisfy one test. If a test is wrong, say why in its own commit, and prove the changed test again with `check_can_fail`.
- Exercise the real user path. Internal setters, test-only endpoints, and mocks of things the product does not isolate do not count. When the safe path is a dry run or test mode, observe what it actually skips instead of trusting its name.
- Check against something the agent did not write: a spec, test vectors, a standard library oracle, a recorded baseline, a reference doc with source links.
- Findings stay findings. When the current code breaks a property, report it with the counterexample in the code's own words, and pin it as a repro check (Set up, step 5). Do not weaken the check, the model, or the journey until it passes.
- A repro check's verdicts: `reproduces` means it fails now and passes with the fix; `does-not-reproduce` means it passes now; `fix-fails` means the fix, or the check, is wrong. Until the bug is fixed, `run_check` and `run_affected_checks` report it as reproducing, not failing, and the report lists it under "Reproduced bugs". A failure that is not the bug, such as a timeout or output that misses `expect`, still counts as a failure, and `notReproduced` says why. Once it passes, clear `reproduces` (an empty string) and prove it again as a regular check.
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
