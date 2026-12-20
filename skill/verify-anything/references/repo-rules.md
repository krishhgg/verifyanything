# Repo rules

## Project setup

Use `va init --dry-run` to preview project files. `va setup` connects personal tools. Keep an existing project script, CI and team rules. Only apply the reviewed plan when authorized. For unattended setup, repeat the same options with `--yes --plan <fingerprint>` from the JSON preview. A project using another stack can pass a command after `--` and describe dependencies with `--prepare`.

If `va checks list` shows `project` runs `./verify.sh`, prove that check first. It already runs the commands inside the script. When adding focused checks, choose one approach.

- Keep `project` as the only registration if one whole-project check is enough.
- If you just created `project` and need separate proofs, register all the underlying commands with their own paths, compare the results to `./verify.sh`, then remove the redundant entry with `va checks rm project`. Keep the script. For an existing registry, review changes with the maintainer first. Strict selection flags removals.

The installed script uses `/bin/sh`. Keep additions portable. If a project needs Bash, declare it in the script, enable `pipefail` for pipelines, and document the dependency. Use the existing CI job when it already sets up this app. An optional `--github` workflow leaves branch rules unchanged.

`va init --undo --dry-run` checks the latest batch. Undo stops if any setup file has later edits, including proof records in `.verify/checks.json`. Review the diff and preserve later work.

## AGENTS.md

Codex, Cursor, and most agents read `AGENTS.md`. Claude Code reads `CLAUDE.md` and Gemini CLI reads `GEMINI.md`; a `CLAUDE.md` (or `GEMINI.md`) containing the single line `@AGENTS.md` makes them read the same file.

`va plan --write` drafts a Verification section from project commands. Update the existing section if there is one. Keep imports and team instructions intact. For example, a game might use the following rules.

```markdown
## Verification

Every PR carries proof that the change works. A PR without evidence is not ready to merge.

- Run everything: `./verify.sh`. It runs every check in `.verify/checks.json`, exits non-zero when any fails, and needs only the project's own tools. Keep it green: a check that finds a real bug becomes a repro check (`va checks add <id> --reproduces "<bug>"`) that `verify.sh` runs through its `repro` wrapper, not a red line.
- Run only what a change touches: `va affected --run`. It needs `va`: install it from your home folder with `(cd ~ && npm install --global verifyanything)`. Without `va`, run `./verify.sh`.
- Tests: `npm test`
- Drive the app: follow `.agents/skills/verify-smash/SKILL.md` and attach screenshots or GIFs to the PR.
- The simulation stays deterministic: no `Math.random`, no wall clock, no browser `Math.sin` in `src/sim/`. Randomness comes from the seeded RNG and time from the tick counter.
- Physics constants come from `docs/reference/physics.md`, each with a source link. Do not change an expected value without changing its source.
- A new check counts only after you have seen it fail on a broken version of the code (`va can-fail`). For a bug fix, the new test fails on main.
- End the PR body with what you did not verify.
- Coverage percentage is a hint, never a gate.
```

If evidence is not required, you will not get it. Name what the PR must carry (screenshots, GIFs, video, transcripts) in so many words.

## What else belongs in the repo

- `verify.sh` (or the repo's `verify` script): one command that runs every check, calling each check's own command, so it runs in CI and on a fresh clone without `va`.
- `.agents/skills/verify-<app>/`: how to launch, check, drive, and prove the app.
- `.verify/checks.json`: every scripted check, its lane, the code it covers, what it proves, and when it was last confirmed.
- `.verify/PLAN.md`: the current verification plan, so the next agent knows which lanes are done and which remain.
- Reference docs and test vectors for anything whose right answer lives outside the code.
- `docs/release-validation.md` for projects that ship binaries.

Commit these. Keep `.verify/runs/` out of git; evidence goes to the PR, not the history.
