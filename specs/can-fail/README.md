# can-fail

`CanFail.tla` models `va can-fail` as `src/core/canFail.ts` implements it. Each action names the function and lines it stands for.

## What the model covers

A run reads each file its break touches once, works out the break from those bytes, and backs them up. It runs the check, writes `.verify/can-fail.lock`, applies the break, runs the check again, restores the files, and deletes the lock. Recovery (`recoverInterruptedBreak`) runs at the start of every run and in `va restore`. It reads the lock and, unless the lock's process is alive and is a different process, restores the files the lock lists.

Writes check hashes in both directions:

- The break is written only over the bytes the snapshot holds. If a file changed during the clean pass, the run stops, undoes what it already wrote, and reports the file.
- A restore writes only over the bytes the break wrote. A file that holds anything else is left as it is, and the run reports where the backup is.

The environment can act between any two steps:

- SIGKILL a process. No handler runs.
- SIGINT or SIGTERM a process while it waits on the broken pass. The handler restores the files, deletes the lock, and exits.
- Start another run or `va restore`, in its own process or as another tool call in the same MCP server.
- Edit a file, or put back its original, the way a person or another agent would.

File contents are tokens: the original, a run's break, or the Nth edit. Two tokens are equal exactly when their sha256 hashes would be. A file can also be absent, so the model covers breaks that create files.

Each file read, write, or delete is one atomic step, and so is each lock write or delete. The code writes a file to a temporary name and renames it into place, so a kill never leaves it half written. Code that runs synchronously between two awaits is several steps in the model, so the model allows more interleavings than one Node process can produce. Safety results still hold for the real code. A violation needs a trace check against the code before you call it a bug: each bug listed below has a failing test.

## Properties

| Property | Meaning |
| --- | --- |
| `NoLostContent` | Once no run is active and a recovery has finished after every killed run, each file holds its original bytes or the person's latest edit. |
| `OneBreakAtATime` | At most one run's break is on disk. |
| `PassesIsolated` | A run's clean or broken pass never runs while another run's break is on disk. Otherwise the verdict describes the wrong break. |
| `SafeRecovery` | No restore overwrites content that its own run's break did not write. |
| `RecoverOnlyDead` | Recovery never restores the files of a run that is still running. |

## Configs

`npm run formal` runs every config. A config's first line says what TLC must report. A config that expects a violation checks only `TypeOK` and that property: TLC runs several workers, so when two properties break at the same depth it could report either one.

| Config | Bounds | Expect | What it shows |
| --- | --- | --- | --- |
| `CanFail.cfg` | 1 run, 2 restores, 2 files (one absent), 2 kills, 1 interrupt, 2 edits | pass | With one run at a time, every property holds, even when someone edits or reverts files mid-run. |
| `CanFail.two-runs.cfg` | 2 runs, 1 restore, 1 kill | `PassesIsolated` | Bug on main. The lock is written only after the clean pass, so a second run's clean pass can run against the first run's break. |
| `CanFail.two-runs-lost-break.cfg` | same | `NoLostContent` | Bug on main. The second run overwrites the lock, and the first run deletes it. A kill then leaves the second run's break with no lock, and `va restore` reports nothing to restore. |
| `CanFail.mcp-parallel-calls.cfg` | 2 runs in one process, 1 restore, 1 kill | `RecoverOnlyDead` | Bug on main. Two `check_can_fail` calls to one MCP server share a pid, so the second treats the first's lock as left by a dead run and undoes its break mid-check. |
| `CanFail.restore-skips-hash-check.cfg` | as `CanFail.cfg`, 1 edit | `SafeRecovery` | Seeded bug, and the code before the hash checks: the restore writes the old bytes over an edit made mid-run. |
| `CanFail.break-skips-hash-check.cfg` | same | `NoLostContent` | Seeded bug, and the code before the hash checks: the break is written over an edit made during the clean pass, and the restore then puts back the bytes from before the edit. |
| `CanFail.check-then-write.cfg` | same | `SafeRecovery` | Known gap. The code hashes a file and then renames over it. An edit that lands between those two calls is overwritten. The window is two system calls wide. |
| `CanFail.lock-after-break.cfg` | as `CanFail.cfg`, no edits | `NoLostContent` | Seeded bug: the lock is written after the break. |
| `CanFail.unlock-before-restore.cfg` | same | `NoLostContent` | Seeded bug: the lock is deleted before the restore. |
| `CanFail.recovery-ignores-owner.cfg` | same | `RecoverOnlyDead` | Seeded bug: recovery skips the check that the lock's process is dead. |

## Tests that tie the model to the code

- `test/canfail-edits.test.ts` (check `can-fail-edits`) edits a file during the clean pass and during the broken pass of a real run. Both times the edit survives. On main both tests fail: the restore writes the original over the edit.
- `test/proof.test.ts` covers recovery from a lock left by a killed run. Recovery restores a file that holds the break and leaves a file someone changed since. It also covers a patch that creates and deletes files, and a file's mode surviving the break and the restore.

## What this does not establish

- TLC checks the model only within the bounds above. It proves nothing about the TypeScript directly.
- The hash check and the rename are two system calls. An edit between them is lost; `CanFail.check-then-write.cfg` shows the trace.
- PID reuse is not modeled. A dead run's pid that a new process takes looks alive, which makes recovery refuse, not restore.
- IO errors are not modeled: no failed writes and no full disk. In the code, a failed restore keeps the lock so the next run tries again.
- The check command's own writes to the files it breaks count as edits. can-fail leaves them in place.
- File modes are not modeled. The code copies the mode onto every file it writes.
