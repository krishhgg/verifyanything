---
name: verify-anything
description: Set up and run verification for any repository and bring back proof. Builds a project-local verify-<app> skill that drives the real app (web, game, API, CLI, desktop, mobile), plus deterministic replay, property-based tests, reference vectors, and formal checks (TLA+, Lean, Kani), proves every check can fail, and writes the PR evidence with screenshots, video, and transcripts. Use when asked to verify a repo or a change, set up e2e, testing, or formal verification, prove a change works, attach proof to a PR, or check whether existing verification still matches the code.
---

# Verify Anything

Your job is to make this repo able to prove its own changes, and then to prove them. Tests passing is not proof when the agent also wrote the tests. Proof is the real app doing the right thing on the real user path, checks that were seen failing on broken code, and an honest list of what was not checked.

Write everything you generate for the next agent, who will read it cold, mid-task, with no memory of this session. The repo carries what it needs to know; the thread does not.

## Tools

The `verifyanything` MCP server and the `va` CLI do the same things. Use the MCP tools when they are connected; otherwise run the CLI from the repo root (`va <command>`, or `npx -y verifyanything@latest <command>` if `va` is not installed).

| Need | MCP tool | CLI |
| --- | --- | --- |
| What is this repo, how does it run, where is the risky code | `survey_repo` | `va survey` |
| Which verification lanes fit, with tools and steps | `plan_verification` | `va plan --write` |
| Which tools are installed for each lane | `doctor` | `va doctor` |
| Save a check every later agent can run | `register_check` | `va checks add <id> --lane <lane> --covers <glob> -- <cmd>` |
| Run a check and keep its output | `run_check` | `va run --check <id>` |
| Run the checks a change touches | `run_affected_checks` | `va affected --run` |
| Prove a check can fail | `check_can_fail` | `va can-fail` |
| Prove runs repeat exactly | `check_determinism` | `va same` |
| Keep a screenshot, video, or transcript | `record_artifact` | `va attach` |
| Record a gap or a finding | `record_note` | `va note` |
| Keep a check that shows a bug until it is fixed | `register_check` with `reproduces` | `va checks add <id> --reproduces "<finding>" ...` |
| PR-ready Markdown of everything above | `evidence_report` | `va report` |
| Make images render in a PR (pushes a branch; ask first) | `publish_evidence` | `va publish` |
| Checks whose code changed since they were confirmed | `verification_drift` | `va drift` |

Evidence lands in `.verify/runs/<run>/`, which is gitignored. The check registry `.verify/checks.json` and the plan `.verify/PLAN.md` are meant to be committed.

If the tools are missing entirely, tell the person to run `npx verifyanything setup` and restart the agent, and carry on with the CLI through `npx`.

## Choose the workflow

- "Set up verification", "make this repo verifiable", "add e2e / formal / property tests": follow **Set up**.
- "Verify this change", "prove it works", "open the PR with proof": follow **Verify a change**.
- "Is the verification still right", after merges or refactors, or on a schedule: follow **Maintain**.
- A named lane only ("model-check the retry logic", "add a verify skill"): read the plan for that lane and its reference, then do that lane end to end.

## Set up

1. **Survey and plan.** Call `survey_repo`, then `plan_verification` with `write: true`. The plan is a starting point built from static signals. Open the files it cites before you trust a verdict; drop a lane whose evidence turns out to be noise and say why.
2. **Fix the base.** If the checkout does not install, build, or start, fix that or report it precisely first. Verification written against a broken base teaches wrong steps. Run `doctor` to see which lane tools are missing and install only what the lanes you will do need.
3. **Repo rules.** Add a Verification section to `AGENTS.md` from the plan's `rulesSection`, keeping only commands that exist. If the team uses Claude Code and there is no `CLAUDE.md`, add one containing `@AGENTS.md`. See [references/repo-rules.md](references/repo-rules.md).
4. **The verify skill (e2e).** This is the one thing to do if you only do one. Build `.agents/skills/verify-<app>/` with Launch, Doctor, Drive, Evidence, Cleanup, and Helpers sections and a feature map, then prove it once end to end. Follow [references/e2e.md](references/e2e.md).
5. **The other recommended lanes, in the plan's order.** Each has a reference:
   - determinism: [references/determinism.md](references/determinism.md)
   - property and reference vectors: [references/property.md](references/property.md)
   - formal: [references/formal.md](references/formal.md)
   - scenarios and release validation: [references/scenarios-and-release.md](references/scenarios-and-release.md)
6. **Register and prove every scripted check.** For each command that verifies something, call `register_check` with the lane, the `covers` globs for the code it is about, a one-sentence `proves`, and `syncCommit: "HEAD"` once you have confirmed it describes the current code. Then `check_can_fail` with a realistic break. A check that comes back `never-fails` is not done. For unit and property tests, a mutation tool finds the breaks you did not think of: [references/mutation.md](references/mutation.md).
7. **Hand off.** Call `evidence_report` with `notVerified` filled in. Tell the person what landed (files, checks, which were seen failing), what each lane found, and what remains. Do not commit or push unless asked.

## Verify a change

1. `run_affected_checks` (pass `base` if the base branch is not main). Every failure is either fixed or reported; never weakened to pass.
2. Drive the changed feature through the repo's verify skill (`.agents/skills/verify-*/SKILL.md`). Exercise the real user path, capture the action and the resulting state, and check side effects (files, rows, messages). `record_artifact` each screenshot, video, or transcript with the feature id and one sentence on what it shows. If the repo has no verify skill, build one first (Set up, step 4) or say plainly that the change was not driven.
3. For each new or changed test, `check_can_fail`. For a bug fix, use `againstRef` with the base branch: the new test must fail on the old code and pass on the new. `againstRef` puts back only tracked files, so commit or stage the fix first; the result lists untracked files it left alone. That one line ("the new tests fail on main") is the strongest proof a PR can carry. If the repo has a mutation tool and the change adds unit or property tests, also run it on the changed files and sort every survivor ([references/mutation.md](references/mutation.md)).
4. If the change touched code that a formal or determinism check covers, rerun that check, and if the change altered what the model describes, update the model from the code (see [references/formal.md](references/formal.md)) before you trust a pass.
5. `evidence_report` with `notVerified` listing every path you did not drive and every platform you did not run on. Put its Markdown in the PR body. Images in a PR need a URL: offer `publish_evidence`, which pushes a separate `verify-evidence/<run>` branch, and only call it with `confirm: true` after the person agrees.

## Maintain

Checks rot when code changes under them. A stale formal check keeps passing while it describes code that no longer exists, and that pass looks like proof. Follow [references/maintain.md](references/maintain.md): run `verification_drift`, read every change to covered code since each sync commit, update the verification from the code (never from the result), rerun, re-prove with `check_can_fail`, and only then `sync_check`. Keep verification edits in their own change, separate from product fixes, and never edit product code during a maintenance pass.

## The proof bar

- A check counts only after you have seen it fail on a broken version of the code. "A check that you have never seen fail proves nothing." (pstack)
- `check_can_fail` is the way to get that proof, and it is meant to edit product files. It plants the break in the real repo, runs the check, and puts every touched file back byte for byte, even after a crash or a kill. That restore protocol is model-checked with TLC and proved with TLAPS, real runs are checked against the model, and tests kill it at every step. Run it on the real repo, not on a copy in a temp directory, and do not write your own copy-and-break script: the proof is recorded in the repo's `.verify/checks.json`, so a proof made anywhere else never reaches it, and the check still reads "never seen failing". The tool warns when the repo looks like a scratch copy (under a temp directory, no git remote).
- It must fail for the reason it claims. A break that stops the code from compiling, loading, or finishing (a syntax error, a missing import, a hang until the timeout) proves only that the check runs. Pass `expect`, a regular expression for the failure the check exists to report (an assertion message, a property name, an invariant), or store it on the check with `register_check`. A broken run whose output does not match comes back `wrong-reason`. Without `expect`, `check_can_fail` names a load or compile crash it recognizes in the explanation and in `crash`, and records it on the proof. It cannot recognize every crash, so still read `broken.tail` and confirm the failure is the one the check is for. If it is not, pick a break that leaves the code running and changes only the behavior.
- One run on each side can catch a flaky check on a lucky run. Pass `times` (3 or more for e2e checks and anything that touches time, the network, or threads). Every unbroken run must pass and every broken run must fail, or the verdict is `flaky`.
- Never delete, skip, or loosen an existing test or check to get a pass, and never special-case the code to satisfy one test. If a test is wrong, say why in its own commit, and prove the changed test again with `check_can_fail`.
- Exercise the real user path. Internal setters, test-only endpoints, and mocks of things the product does not isolate do not count. When the safe path is a dry run or test mode, observe what it actually skips instead of trusting its name.
- Check against something the agent did not write: a spec, test vectors, a standard library oracle, a recorded baseline, a reference doc with source links.
- Findings stay findings. When the current code breaks a property, report it with the counterexample in the code's own words. Do not weaken the check, the model, or the journey until it passes.
- Prove a finding the way you prove a check. A test you wrote that fails on the current code because of the bug is a repro check: `register_check` it with `reproduces` set to the finding in one sentence, then `check_can_fail` with a candidate fix as the break (edits or a patch that fixes the bug, restored afterwards). The verdict must be `reproduces`: it fails now and passes with the fix. `does-not-reproduce` means it passes now; `fix-fails` means the fix, or the check, is wrong. Until the bug is fixed, `run_check` and `run_affected_checks` report it as reproducing, not failing, and the report lists it under "Reproduced bugs". Once it passes, clear `reproduces` (an empty string) and prove it again as a regular check.
- Say what is verified, under which bounds and assumptions, and what is not. A pass covers the examples, bound, or model it ran, never the whole system.
- Coverage percentage is a hint, never a gate. It counts lines that ran, not behavior that something checked.
- Evidence survives cleanup. Kill only processes you started, never by name.

## Other skills

If these are installed, they cover a lane in more depth, and you can use them for it: pstack's `/create-verification-skill`, `/maintain-verification-skill`, `/create-formal-verification-skill`, `/maintain-formal-verification-skill`, and `/statechart` (reads TLC results as the shortest path in plain words, and draws statecharts), and the `e2e` skill and its `create-verification-skill` from TesterArmy for web and mobile apps. Whatever they generate, register the resulting commands with `register_check` and prove them with `check_can_fail`, so the repo's registry stays the single list of what verifies this code.

## Report back

End with a short summary the person can act on:

- What now exists in the repo (paths) and which checks are registered, with fail-first status for each.
- What each lane found, in plain words. Counterexamples as numbered steps in the code's terms.
- The evidence report path, or the Markdown itself when a PR body is the goal.
- What was not verified, and the next lane worth doing.
