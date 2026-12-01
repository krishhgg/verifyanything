# can-fail

`CanFail.tla` models `va can-fail` as `src/core/canFail.ts` implements it at commit adc084c. Each action names the function and lines it stands for.

## What the model covers

A run reads the files its break touches and backs them up, runs the check, writes `.verify/can-fail.lock`, applies the break, runs the check again, restores the files, and deletes the lock. Recovery (`recoverInterruptedBreak`) runs at the start of every run and in `va restore`. It reads the lock and, unless the lock's process is alive and is a different process, restores the files the lock lists.

The environment can act between any two steps:

- SIGKILL a process. No handler runs.
- SIGINT or SIGTERM a process while it waits on the broken pass. The handler restores the files, deletes the lock, and exits.
- Start another run or `va restore`, in its own process or as another tool call in the same MCP server.
- Edit a file, the way a person or another agent would.

File contents are tokens: the original, a run's break, or the Nth edit. Two tokens are equal exactly when their sha256 hashes would be. A file can also be absent, so the model covers breaks that create files.

Each file read, write, or delete is one atomic step, and so is each lock write or delete. Code that runs synchronously between two awaits is several steps in the model, so the model allows more interleavings than one Node process can produce. Safety results still hold for the real code. A violation needs a trace check against the code before you call it a bug: each one listed below has a failing test.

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
| `CanFail.cfg` | 1 run, 2 restores, 2 files (one absent), 2 kills, 1 interrupt | pass | With one run and no other writer, the code on main keeps every property. |
| `CanFail.edit-during-run.cfg` | as above, plus 1 edit | `SafeRecovery` | Bug on main. A file edited while the break is applied gets the old bytes written over the edit. |
| `CanFail.two-runs.cfg` | 2 runs, 1 restore, 1 kill | `PassesIsolated` | Bug on main. The lock is written only after the clean pass, so a second run's clean pass can run against the first run's break. |
| `CanFail.two-runs-lost-break.cfg` | same | `NoLostContent` | Bug on main. The second run overwrites the lock, the first deletes it, and a kill then leaves the second run's break with no lock. `va restore` reports nothing to restore. |
| `CanFail.mcp-parallel-calls.cfg` | 2 runs in one process, 1 restore, 1 kill | `RecoverOnlyDead` | Bug on main. Two `check_can_fail` calls to one MCP server share a pid, so the second treats the first's lock as left by a dead run and undoes its break mid-check. |
| `CanFail.lock-after-break.cfg` | as `CanFail.cfg` | `NoLostContent` | Seeded bug: the lock is written after the break. |
| `CanFail.unlock-before-restore.cfg` | as `CanFail.cfg` | `NoLostContent` | Seeded bug: the lock is deleted before the restore. |
| `CanFail.recovery-ignores-owner.cfg` | as `CanFail.cfg` | `RecoverOnlyDead` | Seeded bug: recovery skips the check that the lock's process is dead. |

The four bugs on main reproduce against the real code. With a file edited during the broken pass, the restore puts the original back over the edit. With an edit during the clean pass, the break is written over the edit and the restore puts the original back. Two CLI runs plus a SIGKILL leave `b.txt` holding the break after `va restore` reports "Nothing to restore." Two runs in one process end with `ENOENT` on the lock.

## What this does not establish

- TLC checks the model only within the bounds above. It proves nothing about the TypeScript directly.
- PID reuse is not modeled. A dead run's pid that a new process takes looks alive, which makes recovery refuse, not restore.
- IO errors are not modeled: no failed or torn writes, no full disk.
- The check command's own file writes count as edits.
- File modes are not modeled. The code restores content only.
