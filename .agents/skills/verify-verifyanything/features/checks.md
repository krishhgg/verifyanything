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
- **Run.** `NO_COLOR=1 va run --repo <root>/repo --check unit` prints `pass unit <time>` and `output: .verify/runs/<run>/output/unit-<id>.stdout.txt`, and exits 0. That path opens from `<root>/repo`. The file starts with a header: `$ npm test`, `# cwd: <root>/repo`, `# started: <time>`, and `# exit: 0`. Break the code by hand (`sed -i 's/year % 4 === 0/year % 4 === 1/' <root>/repo/src/calendar.js`): the run prints `FAIL (exit 1)` with the failing test tail and exits 1. Restore with `git -C <root>/repo checkout src/calendar.js`.
- **Command change.** After a can-fail run (see [can-fail.md](./can-fail.md)), `va checks add unit --repo <root>/repo --lane unit -- node --test` prints `Updated unit`. `va checks` shows `never seen failing` again, and still shows `covers src/**, test/**` and the proves line. Passing `--covers 'src/calendar.js'` on an update replaces both globs with that one.
- **Sync and remove.** `va checks sync unit --repo <root>/repo` prints `unit now syncs at <10-char sha>.` `va checks rm unit --repo <root>/repo` prints `Removed unit.`; a second time prints `error No check "unit". List checks with va checks.` and exits 1.
- **MCP.** `mcp-call.mjs call register_check '{"id":"unit","lane":"unit","command":"npm test","covers":["src/**"],"syncCommit":"HEAD"}' --repo <root>/repo` returns `{"check": {...}, "created": true}`. `run_check` with `{"checkId":"missing"}` exits 1 with `No check "missing" in .verify/checks.json`.
- **Proof.** Attach the transcript and the final `checks.json` with `--feature checks`.

## Gotchas

- A `--repo` path that does not exist, or is a file, is an error that names it. Nothing is created there.
- Every write keeps `checks.json` sorted by id, so two branches that each add a check change different lines. A file written before that keeps its order until its next write.
- A can-fail proof records `failFirst.content`, a hash of the covered files on disk when it ran. `va checks` and `va drift` say `seen failing on older code` once the covered files differ from it.
- On an update, `--covers` replaces the check's globs. It does not add to them. Leave it out to keep them.
- Flags after `--` belong to the command. `va checks add unit --lane unit -- npm test --json` registers the command `npm test --json`.
- `--covers` takes one glob per flag or a comma list. A comma inside `{}` stays in its glob, so `--covers 'src/**/*.{ts,tsx}'` is one glob. A glob without a slash, such as `*.js`, matches the file name at any depth.
- `va checks add` refuses a cover that can never match a repo path (an absolute path, a leading `/`, `..`, or `.`), and prints a `warning` line for each cover that matches no file.
- `va run` does not wait for a can-fail run in progress. A check run while can-fail has the code broken fails for that reason.
