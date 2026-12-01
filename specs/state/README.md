# Concurrent state writes (RegistryWrites, RunEvidence)

Two agents can work in one repo, each with its own MCP server, and a person can run `va` commands next to them. All of them write `.verify/checks.json` and the evidence under `.verify/runs/`. These models check that concurrent calls never lose a check, a fail-first record, an evidence entry, or an artifact.

Run them with `node scripts/tlc.mjs specs/state`.

## Who interleaves

Inside one Node process, `upsertCheck`, `recordFailFirst`, `addEntry`, `recordArtifact`, and `currentRun` use synchronous file calls and run to the end without yielding. Parallel tool calls to one MCP server therefore cannot interleave inside them. Separate processes can: two MCP servers, or CLI calls. So each client in the models is a process, and each file system call is one step.

The exception is `checkCanFail`. It reads the check's command, awaits two runs of it, and only then calls `recordFailFirst`. Any call can land in between, even in the same process.

## RegistryWrites

Code: `loadRegistry`, `saveRegistry`, `upsertCheck`, `removeCheck`, `syncCheck`, and `recordFailFirst` in `src/core/checks.ts`. Also `getCheck` and the `recordFailFirst` call in `src/core/canFail.ts`.

Each call takes the state lock, reads `checks.json`, writes a temp file, renames it into place, and releases the lock. The state lock is `.verify/runs/state.lock`, created exclusively. Any client may die at any step. If the lock's owner has died, a waiter takes a second lock, the breaker, checks again that the owner is dead, and only then deletes the lock. A waiter that cannot get in gives up with an error after a timeout.

| Property | Meaning |
| --- | --- |
| `NoLostUpdate` | Whenever `checks.json` is readable, it equals every finished write applied in the order the writes finished. No check or fail-first record is lost. |
| `RegistryReadable` | A killed process never leaves `checks.json` unreadable. |
| `FailFirstMatchesCommand` | A fail-first record belongs to the command the check has now. |

## RunEvidence

Code: `currentRun`, `startRun`, `addEntry`, `readEntries`, and `recordArtifact` in `src/core/evidence.ts`.

Calls are notes (`currentRun`, then `addEntry`), artifacts (`currentRun`, then a numbered copy, then `addEntry`), and new runs (`startRun`, as in `va new-run` or `va report --close`). In the fixed design, `currentRun` reads `runs/CURRENT` without a lock. When it names no run, `currentRun` takes the state lock, reads it again, and makes a run only if there is still none. `startRun` takes the lock too. `CURRENT` is written to a temp file and renamed. An artifact copy refuses to replace a file and tries the next number.

| Property | Meaning |
| --- | --- |
| `NoLostEntry` | Every entry is in the run `CURRENT` names, or in a run someone closed on purpose. An entry in a run that `CURRENT` stopped naming by accident never reaches a report. |
| `EntryOrder` | One client's entries in a run sort in the order that client recorded them. |
| `UniqueArtifactNames` | No two artifact entries name the same file. |
| `ArtifactsKept` | Every artifact entry's file still holds the bytes that call copied. |

## Configs

| Config | Expect | What it shows | Status |
| --- | --- | --- | --- |
| `RegistryWrites.cfg` | pass | The fixed write path: three processes, one call each, crashes anywhere. | Fixed in #44 |
| `RegistryWrites.two-calls.cfg` | pass | The same, two processes with two calls each. | Fixed in #44 |
| `RegistryWrites.no-lock.cfg` | `NoLostUpdate` | Two processes read the same `checks.json`, and the second save drops the first one's change. | Bug on main, confirmed |
| `RegistryWrites.direct-write.cfg` | `RegistryReadable` | A process killed while `writeFileSync` writes `checks.json` in place leaves it truncated. | Bug on main |
| `RegistryWrites.no-breaker.cfg` | `NoLostUpdate` | Breaking a stale lock by reading its dead owner and then deleting the file lets two waiters both get in. | Seeded, to show why the breaker exists |
| `RegistryWrites.stale-fail-first.cfg` | `FailFirstMatchesCommand` | `register_check` changes a command while `check_can_fail` runs the old one. The old run's proof is then recorded on the new command, which was never seen failing. | Bug on main, still open |
| `RegistryWrites.fail-first-checks-command.cfg` | pass | The remedy: record fail-first only if the check still has the command that ran. | `recordFailFirst` takes the command in #44; `canFail.ts` must pass it |
| `RunEvidence.cfg` | pass | The fixed run and artifact handling, two processes with three calls each. | Fixed in #44 |
| `RunEvidence.racy-current.cfg` | `NoLostEntry` | Two processes find no run and both make one. `CURRENT` names one, and the other's first entry reaches no report. The same happens when a reader catches `CURRENT` half written. | Bug on main |
| `RunEvidence.artifact-overwrite.cfg` | `UniqueArtifactNames` | Two processes count the same artifacts and copy to the same name. The second copy replaces the first. | Bug on main |
| `RunEvidence.order-on-main.cfg` | pass | Main today keeps one client's entries in order, because a client's count of entry files only grows. | Confirms main |

## Bounds

- RegistryWrites: two check ids, two commands, and three processes with one call each, or two with two calls each. Any process may die at any step.
- RunEvidence: one artifact label, and two processes with three calls each. No crashes.

Symmetry over processes keeps each config under ten seconds.

## What this proves, and what it does not

TLC proves the models, not the TypeScript. The concurrency tests in `test/` tie them to the code: they run real parallel processes against a temp repo.

Not modeled:

- Clock skew and pid reuse. A lock counts as stale only when its owner's pid is not running on this host. A reused pid, or a lock from another host on a shared disk, looks alive, so the waiter times out with an error instead of breaking it. That is safe, but not live.
- A process that dies after creating the lock file but before writing its pid into it. The code treats an empty lock older than a few seconds as stale. The model has no clock.
- A breaker lock left by a process that died while breaking. Waiters then time out with an error that names the files to delete.
- A call that read `CURRENT`, then saw another client close that run, still writes its entry to the closed run. `NoLostEntry` allows this, since the close was on purpose, but that entry is not in the closed run's report.
- Random-name collisions: run ids share a second and two random bytes, and entry ids use three random bytes.
- Power loss. Nothing calls `fsync`.
