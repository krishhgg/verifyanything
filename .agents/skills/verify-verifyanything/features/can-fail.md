# Fail-first proof

`va can-fail` proves a check can catch a break. It runs the check on the current code, plants a break, runs it again, and restores every file byte for byte. Only a check that passed clean and failed broken is `can fail`. Every run takes the lock, a folder of numbered generations at `.verify/can-fail.lock/<n>.json`, so only one run touches the repo at a time. A run that is killed in the middle leaves its generation in state `breaking`, and the next run or `va restore` puts the files back.

## Sub-features

- `can-fail-edit` plants a find-and-replace break with `--edit <file> --find <text> --replace <text> [--all]`.
- `can-fail-patch` plants a unified diff with `--patch <file>`.
- `can-fail-against` checks a bug fix: the check must fail on `--against <ref>` and pass on the current code. It puts back only tracked files and lists untracked product files as not touched.
- `can-fail-verdicts` reports `can-fail`, `never-fails`, `baseline-fails`, `inverted`, `wrong-reason`, `flaky`, or `error`, and exits 0 only for `can-fail`.
- `can-fail-reason` checks why the broken run failed: `--expect <regex>` (or `va checks add --expect`) must match its output, and without it a load or compile crash is quoted in the explanation and stored as `crash` on the proof.
- `can-fail-times` runs each side `--times <n>` times. Runs that disagree make the verdict `flaky`.
- `can-fail-repro` proves a repro check (registered with `--reproduces "<finding>"`): the break is a candidate fix, and the verdict is `reproduces`, `does-not-reproduce`, or `fix-fails`.
- `can-fail-record` stores the fail-first record on the registered check.
- `can-fail-restore` puts files back after a killed run (`va restore`, MCP `restore_interrupted_break`).

## How to get to it (user POV)

- `va can-fail --check <id> --edit ... --find ... --replace ... --describe "<the break>"`.
- `va can-fail --check <id> --patch break.diff`, or `va can-fail ... -- <command>` for an unregistered command.
- `va can-fail --check <id> --against main`.
- `va restore`.
- MCP `check_can_fail` and `restore_interrupted_break`.

## Driving it with the CLI

Preconditions:

- A fresh root with the `unit` check registered as in [checks.md](./checks.md) (`--covers 'src/**' --covers 'test/**' --sync -- npm test`).
- `sha256sum <root>/repo/src/calendar.js` saved before each drive.

- **Can fail.** `NO_COLOR=1 va can-fail --repo <root>/repo --check unit --edit <root>/repo/src/calendar.js --find "if (year % 100 === 0) return false;" --replace "" --describe "the century rule is removed"` prints `can fail unit`, `The check passes on the current code and fails when the century rule is removed. It can catch this break.`, and `unbroken: pass, broken: fail (exit 1), files restored: yes`. Exit 0. The hash of `calendar.js` matches the saved one, and `va checks --repo <root>/repo` now says `seen failing`.
- **Never fails.** `va can-fail --repo <root>/repo --check unit --edit <root>/repo/README.md --find "leap years" --replace "leap yeers" --describe "the README has a typo"` prints `never-fails unit` and `It does not detect this break, so a pass proves nothing about it.`, and exits 1. `README.md` is restored.
- **Baseline fails.** Break the code by hand first (`sed -i 's/year % 4 === 0/year % 4 === 1/' <root>/repo/src/calendar.js`). Then `va can-fail --repo <root>/repo --check unit --edit <root>/repo/README.md --find "leap years" --replace "x" --describe "typo"` prints `baseline-fails unit`, `The check already fails on the current code, so the break proves nothing.`, the failing test tail, and exits 1. Restore with `git -C <root>/repo checkout .`.
- **Patch.** Write a diff that changes `return year % 4 === 0;` to `return year % 4 === 1;` to `<root>/break.diff` (`git -C <root>/repo diff` after a hand edit, then `git checkout .`), and run `va can-fail --repo <root>/repo --check unit --patch <root>/break.diff --describe "the divisor rule is inverted"`. It prints `can fail unit`, and the file is restored.
- **Against a base.** Make a bug fix on a branch: `git -C <root>/repo checkout -b reject-strings`, append a test `test('rejects a year given as text', () => { assert.throws(() => isLeapYear('2024'), TypeError); });` to `test/leap.test.js`, add `if (!Number.isInteger(year)) throw new TypeError('year must be an integer');` as the first line of `isLeapYear`, and commit both. `va can-fail --repo <root>/repo --check unit --against main` prints `can fail unit` and `fails when product code put back to main (1 file), tests kept as they are now`. Exit 0, and `git status` shows only `?? .verify/`.
- **Against, nothing new.** A branch that changes only test files fails with `error Nothing to put back: every tracked file that differs from main matches the keep globs, so the check would run against the same code.` and exits 1. A branch that also changes product code but whose new test already passes on `main` comes back `never-fails`, the honest answer for a test that guards nothing new.
- **Killed mid-run.** Start a slow run in the background and record its PID: `(NO_COLOR=1 va can-fail --repo <root>/repo --edit <root>/repo/src/calendar.js --find "year % 400 === 0" --replace "year % 400 === 1" --describe "the 400-year rule is broken" -- sh -c "sleep 3; npm test" > <root>/cf.out 2>&1 & echo $! > <root>/cf.pid; wait) &`. After about 4.5 seconds `<root>/repo/src/calendar.js` contains `400 === 1`, and the highest-numbered file in `<root>/repo/.verify/can-fail.lock/` has `"state": "breaking"` and the run's `pid`. `kill -9 $(cat <root>/cf.pid)`. The broken line and that generation stay. `va restore --repo <root>/repo` prints `Restored src/calendar.js.` and the hash matches the saved one. The lock folder stays: it now holds one newer generation, the restore's own, with `"state": "done"`. That is normal. A second `va restore` prints `Nothing to restore.`
- **Live lock.** While a can-fail run is still alive, `va restore --repo <root>/repo` prints `error Another can-fail run (pid <n>) is changing files in this repo. Wait for it to finish.`, exits 1, and changes nothing. During its broken pass, `va run --repo <root>/repo --check unit` prints `error A can-fail run (pid <n>, started <time>) has a break on disk in this repo, so this check would run against it. Wait for it to finish, then rerun.` and exits 1. After a `kill -9` mid-break it says `was interrupted and left its break in src/calendar.js. Run va restore, then rerun.` until `va restore`.
- **Wrong reason.** In a scratch repo with `f.js` = `exports.double = (x) => x * 2;` and `t.js` asserting `double(2) === 4`, register `node t.js` as `double`. `va can-fail --check double --edit f.js --find "x * 2" --replace "x * 2 +"` prints `can fail double` and `the broken run crashed before the check could run: "SyntaxError: Unexpected token ';'"`, and `va checks --json` shows that line as `failFirst.crash`. Add `--expect AssertionError` and it prints `wrong-reason double` and exits 1.
- **Repro check.** Change `return year % 4 === 0;` to `return year % 4 === 1;` in `<root>/repo/src/calendar.js` and commit it as the bug. `va checks add leap-bug --repo <root>/repo --lane unit --reproduces "2024 is not a leap year" -- npm test`, then `va can-fail --repo <root>/repo --check leap-bug --edit <root>/repo/src/calendar.js --find "year % 4 === 1" --replace "year % 4 === 0" --describe "the divisor rule is fixed"` prints `reproduces leap-bug` and `It reproduces the bug: 2024 is not a leap year.`, exits 0, and restores the file. `va run --repo <root>/repo --check leap-bug` prints `reproduces leap-bug: 2024 is not a leap year` and exits 0. `va report --repo <root>/repo` has a `### Reproduced bugs` section.
- **Flaky.** A check that fails on its second run only, with `--times 3`, prints `flaky`, `Unbroken, it passed 2 of 3 runs`, and exits 1.
- **MCP.** `mcp-call.mjs call check_can_fail '{"checkId":"unit","description":"every year divisible by 4 is a leap year","edits":[{"file":"src/calendar.js","find":"if (year % 100 === 0) return false;","replace":""}]}' --repo <root>/repo` returns `"verdict": "can-fail"` and `"restored": true`.
- **Proof.** Attach the transcripts and the before and after hashes with `--feature can-fail`.

## Gotchas

- To investigate a failing check, use an ancestor with `--against <ref> --times 2 --expect '<diagnostic>'`. Look for `candidate-only`, `also-on-base` or `inconclusive`. A base failure is an observation. It cannot turn the current failure into a pass.

- `--find` must match exactly once unless `--all` is set. A typo prints `error The text to find was not found in <file>.` and exits 1 before anything runs.
- Two can-fail runs never overlap, whether they are two processes or two `check_can_fail` calls in one MCP server. The second fails at once with `Another can-fail run (pid <n>) is changing files in this repo. Wait for it to finish.` and changes nothing. Retry it after the first ends.
- `kill -9` on the `va` process leaves its child command running until it exits on its own. Wait for it before you read results from that repo.
- Never kill a can-fail run by name. Use the PID you recorded or the `pid` in the highest-numbered `.verify/can-fail.lock/<n>.json`.
