# Check registry and runs

`.verify/checks.json` is the list of commands that verify a repo, each with a lane, the files it covers, one sentence on what it proves, whether it was ever seen failing, and the commit where someone last confirmed it describes the code. `va run` runs a check and keeps its output as evidence.

## Sub-features

- `checks-add` adds or updates a check from `va checks add <id> --lane <lane> --covers <glob> --proves <text> [--sync] -- <command>`.
- `checks-list` prints each check with `seen failing` or `never seen failing` and its drift status.
- `checks-sync` moves a check's sync commit to `HEAD` or `--ref`.
- `checks-rm` removes a check.
- `checks-command-change` clears the fail-first record when a check's command changes.
- `run-check` runs a registered check, or `va run -- <command>`, and saves stdout and stderr in the current evidence run.

## How to get to it (user POV)

- `va checks`, `va checks add`, `va checks rm`, `va checks sync`.
- `va run --check <id>`, `va run -- <command>`.
- MCP `register_check`, `list_checks`, `sync_check`, `remove_check`, `run_check`.

## Driving it with the CLI

Preconditions:

- A fresh root.

- **Empty.** `va checks --repo <root>/repo` prints `No checks registered. Add one with: va checks add <id> --lane <lane> --covers 'src/**' -- <command>`.
- **Add.** `va checks add unit --repo <root>/repo --lane unit --covers 'src/**' --covers 'test/**' --proves "isLeapYear follows the Gregorian rules" --sync -- npm test` prints `Added unit. Next: prove it can fail with va can-fail ...`. `<root>/repo/.verify/checks.json` has one check with `"command": "npm test"`, both globs, and `syncCommit` equal to `git -C <root>/repo rev-parse HEAD`.
- **List.** `NO_COLOR=1 va checks --repo <root>/repo` prints `unit [unit] never seen failing, in sync`, then `npm test`, `covers src/**, test/**`, and the proves line.
- **Run.** `NO_COLOR=1 va run --repo <root>/repo --check unit` prints `pass unit <time>` and an `output:` line, and exits 0. The stdout file under `<root>/repo/.verify/runs/<run>/output/` starts with a header: `$ npm test`, `# cwd: <root>/repo`, `# started: <time>`, and `# exit: 0`. Break the code by hand (`sed -i 's/year % 4 === 0/year % 4 === 1/' <root>/repo/src/calendar.js`): the run prints `FAIL (exit 1)` with the failing test tail and exits 1. Restore with `git -C <root>/repo checkout src/calendar.js`.
- **Command change.** After a can-fail run (see [can-fail.md](./can-fail.md)), `va checks add unit --repo <root>/repo --lane unit --covers 'src/**' --covers 'test/**' -- node --test` prints `Updated unit`, and `va checks` shows `never seen failing` again.
- **Sync and remove.** `va checks sync unit --repo <root>/repo` prints `unit now syncs at <10-char sha>.` `va checks rm unit --repo <root>/repo` prints `Removed unit.`; a second time prints `No check unit.`
- **MCP.** `mcp-call.mjs call register_check '{"id":"unit","lane":"unit","command":"npm test","covers":["src/**"],"syncCommit":"HEAD"}' --repo <root>/repo` returns `{"check": {...}, "created": true}`. `run_check` with `{"checkId":"missing"}` exits 1 with `No check "missing" in .verify/checks.json`.
- **Proof.** Attach the transcript and the final `checks.json` with `--feature checks`.

## Gotchas

- Updating a check with `va checks add <id>` and no `--covers` empties its covers in 0.1.0, and `drift` then reports it `unknown`. Pass the globs again on every update. The MCP `register_check` keeps them when `covers` is left out.
- Flags after `--` belong to the command. `va checks add unit --lane unit -- npm test --json` registers the command `npm test --json`.
- `--covers` takes one glob per flag or a comma list. A glob without a slash, such as `*.js`, matches only at the repo root.
- `va run` does not wait for a can-fail run in progress. A check run while can-fail has the code broken fails for that reason.
- The `output:` line elides the run folder as `.verify/runs/.../`. Find the run in `.verify/runs/CURRENT`.
