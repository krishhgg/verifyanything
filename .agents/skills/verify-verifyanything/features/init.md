# Set up a project

## Sub-features

- `init-preview` names the project command, setup steps, changes, warnings and blockers. It runs no project code.
- `init-apply` writes approved additions. A changed preview invalidates `--plan`.
- `init-github` adds a reviewed workflow for a locked npm or Python environment. It never changes branch rules.
- `init-undo` restores the last batch in this checkout. It refuses to overwrite later edits.

## How to get to it (user POV)

Run `va init --dry-run` in a Git checkout. Run `va init` to review it in a terminal. The default answer is no. This command uses the CLI only.

## Driving it with the CLI

Use the fixture's stand-in home. Make a separate local clone of `<root>/repo` at `<root>/project`. The fixture has no external dependencies. In the clone, create its lockfile with `npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund`. Record `git status --short`.

1. Run `va init --dry-run --json --github --covers 'src/**'`. Read the proposed commands and note the fingerprint. Verify that Git status is identical.
2. Run `va init --github --covers 'src/**'` in a real terminal. Decline and check Git status again. Repeat and approve. The equivalent scripted approval is `va init --github --covers 'src/**' --yes --plan <fingerprint>`.
3. Read `AGENTS.md` and the client imports. Inspect `.verify/checks.json` and the workflow with a second command. Run `./verify.sh` directly. Repeat the preview with the original options and confirm there are no additions.
4. In the disposable clone, edit a generated instruction. Confirm `va init --undo --dry-run` names the conflict. Restore the exact bytes, approve `va init --undo` and compare Git status to step 1.
5. Save the terminal output and list which checks ran locally. Record a GitHub status only after inspecting a hosted run.

## Gotchas

The generated gate uses `/bin/sh`. Exercise any copied shell recipe under that shell. A proof that changes the registry counts as a later edit. A separate clone receives the committed commands, but the undo record stays in the original checkout's Git directory.
