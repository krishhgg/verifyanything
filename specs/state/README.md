# Concurrent state writes (RegistryWrites, RunEvidence)

Two agents can work in one repo, each with its own MCP server, and a person can run `va` commands next to them. All of them write `.verify/checks.json` and the evidence under `.verify/runs/`. These models check that concurrent calls never lose a check, a fail-first record, an evidence entry, or an artifact.

Run them with `node scripts/tlc.mjs specs/state`.

## Who interleaves

Inside one Node process, `upsertCheck`, `recordFailFirst`, `addEntry`, `recordArtifact`, and `currentRun` use synchronous file calls and run to the end without yielding. Parallel tool calls to one MCP server therefore cannot interleave inside them. Separate processes can: two MCP servers, or CLI calls. So each client in the models is a process, and each file system call is one step.

Three calls are exceptions. Each awaits a command between file calls, so any call can land in between, even in the same process. `checkCanFail` reads the check's command, awaits its runs, then writes its result and calls `recordFailFirst`. `runAndRecord` (`va run`, `run_check`, `va affected --run`) and `checkDeterminism` (`va same`, `check_determinism`) read `CURRENT` when they start, await their commands, then write the result.

## RegistryWrites

Code: `loadRegistry`, `saveRegistry`, `upsertCheck`, `removeCheck`, `syncCheck`, and `recordFailFirst` in `src/core/checks.ts`. Also `getCheck` and the `recordFailFirst` call in `src/core/canFail.ts`.

A check is either a regular check or a repro check, one registered with `reproduces`. A regular check's proof passes on the current code and fails with a break. A repro check's proof is the other way round: it fails on the current code and passes with a fix. So a proof judged as one kind is no proof of the other. `upsertCheck` clears the proof when the command or the kind changes, and `recordFailFirst` records nothing if either changed while can-fail ran.

Each call takes the state lock, reads `checks.json`, writes a temp file, renames it into place, and releases the lock. The state lock is `.verify/runs/state.lock`, created exclusively. Any client may die at any step. If the lock's owner has died, a waiter takes a second lock, the breaker, checks again that the owner is dead, and only then deletes the lock. A waiter that cannot get in reads the lock file's owner each time it tries. Its timeout judges the holder: the clock starts again whenever another call takes the lock, and the waiter says the lock was held too long, and may be deleted, only when one holder kept it for the whole timeout. Behind live calls that take turns it keeps waiting, up to a much larger overall bound, and then says the repo is busy.

| Property | Meaning |
| --- | --- |
| `NoLostUpdate` | Whenever `checks.json` is readable, it equals every finished write applied in the order the writes finished. No check or fail-first record is lost. |
| `RegistryReadable` | A killed process never leaves `checks.json` unreadable. |
| `FailFirstMatchesCommand` | A fail-first record belongs to the command the check has now. Since #75 `canFail.ts` passes the command that ran, and `recordFailFirst` records nothing if the check's command has changed. |
| `FailFirstMatchesKind` | A fail-first record belongs to the kind of check it is now. Since #167 `canFail.ts` passes the `reproduces` it judged the run by, and `recordFailFirst` records nothing if the check was switched between a repro check and a regular one. |
| `StuckAdviceAccurate` | The "held for over 10s, delete it" error names a holder that kept the lock for the whole wait it counted: no other call took the lock in between. |

## RunEvidence

Code: `currentRun`, `startRun`, `addEntry`, `addEntryToCurrentRun`, `readEntries`, `recordNote`, and `recordArtifact` in `src/core/evidence.ts`; `runAndRecord` in `src/core/checks.ts`; the end of `checkCanFail` in `src/core/canFail.ts`; the end of `checkDeterminism` in `src/core/determinism.ts`; `buildReport` in `src/core/report.ts`.

Calls are:

- notes: `addEntryToCurrentRun`, which takes the lock, reads `CURRENT`, and writes the entry;
- artifacts: a copy to a temp file, then `addEntryToCurrentRun`, which moves the copy to the next free number and writes the entry;
- new runs: `startRun`, as in `va new-run`;
- check results, from `va run`, `run_check`, `va affected --run`, can-fail, and `va same`: `currentRun` when the check starts, then the command runs, then `addEntryToCurrentRun`;
- closes: `va report --close`, which adds the gap it was given as a note, reads the run's entries, writes its report, and starts the next run. Right after a close, the run it started is empty; a close then reports the run the last close closed, adds its gap there, and starts no run.

`currentRun` reads `runs/CURRENT` without a lock. When it names no run, `currentRun` takes the state lock, reads it again, and makes a run only if there is still none. `startRun` takes the lock too. `CURRENT` is written to a temp file and renamed. An artifact copy refuses to replace a file and tries the next number.

Since #76, a check result goes to the run that is current when the command finishes, not the one it started in. `addEntryToCurrentRun` holds the state lock from reading `CURRENT` to writing the entry. `va report --close` holds the same lock from reading `CURRENT` and its entries to starting the next run. So a result is written either before the close reads the entries, and the report lists it, or after the next run starts, and it goes there.

Notes and artifacts take the same lock. Before that, they read `CURRENT` and wrote without it, and a note recorded while `va report --close` ran could land in the closed run after its report. `RunEvidence.note-during-close.cfg` shows this with `BugNoteUnlocked`. The temp copy of an artifact happens before the lock, so a large video does not hold it; the model leaves that copy out because it touches no shared file.

| Property | Meaning |
| --- | --- |
| `NoLostEntry` | Every entry is in the run `CURRENT` names, or in a run someone closed on purpose. An entry in a run that `CURRENT` stopped naming by accident never reaches a report. |
| `EntryOrder` | One client's entries in a run sort in the order that client recorded them. Entry times are in milliseconds, so two entries can share one; the sequence number in each file name keeps them apart. |
| `UniqueArtifactNames` | No two artifact entries name the same file. |
| `ArtifactsKept` | Every artifact entry's file still holds the bytes that call copied. |
| `ReportHasEveryResult` | A closed run's report lists every check result in that run. No result lands in a run after `va report --close` wrote its report. |
| `ReportHasEveryEntry` | The same for every entry, notes and artifacts included. Both check each run's latest report: a second close that adds a gap to a closed run writes its report again. |
| `FollowUpReportsEvidence` | A run a close started is never reported holding nothing but a close's gaps. A second close reports the results the first one closed, and publish, which follows the same rule, pushes them. |

## Configs

| Config | Expect | What it shows | Status |
| --- | --- | --- | --- |
| `RegistryWrites.cfg` | pass | The write path today: three processes, one call each, crashes anywhere. can-fail records a proof only if the check still has the command that ran and is still the same kind. | Fixed in #44, #75, and #167 |
| `RegistryWrites.two-calls.cfg` | pass | The same, two processes with two calls each. | Fixed in #44, #75, and #167 |
| `RegistryWrites.no-lock.cfg` | `NoLostUpdate` | Two processes read the same `checks.json`, and the second save drops the first one's change. | Main before #44, confirmed there |
| `RegistryWrites.direct-write.cfg` | `RegistryReadable` | A process killed while `writeFileSync` writes `checks.json` in place leaves it truncated. | Main before #44 |
| `RegistryWrites.waiter-clock.cfg` | `StuckAdviceAccurate` | A waiter's timeout counts its own wait from the start. It sees one holder, that call releases the lock, another takes it, and the waiter says the lock was held for over 10s and should be deleted, while live calls are working. | Main before this fix; seen by the benchmark agent at a load average near 40 |
| `RegistryWrites.no-breaker.cfg` | `NoLostUpdate` | Breaking a stale lock by reading its dead owner and then deleting the file lets two waiters both get in. | Seeded, to show why the breaker exists |
| `RegistryWrites.stale-fail-first.cfg` | `FailFirstMatchesCommand` | `register_check` changes a command while `check_can_fail` runs the old one. The old run's proof is then recorded on the new command, which was never seen failing. | Main before #75 |
| `RegistryWrites.repro-switch.cfg` | `FailFirstMatchesKind` | `register_check` switches a check to a repro check, or back, while `check_can_fail` runs it. `recordFailFirst` checks only the command, so the run's proof is recorded on a check that was never proven as its new kind. | Main before #167 |
| `RunEvidence.cfg` | pass | Run and artifact handling: notes, artifacts, and new runs, two processes with three calls each. | Fixed in #44 |
| `RunEvidence.results.cfg` | pass | Every kind of call, check results and closes included, two processes with two calls each. No entry of any kind lands in a run after its report, and a close right after a close reports the run the first one closed. | Fixed in #76 and the note lock |
| `RunEvidence.racy-current.cfg` | `NoLostEntry` | Two processes find no run and both make one. `CURRENT` names one, and the other's first entry reaches no report. The same happens when a reader catches `CURRENT` half written. | Main before #44 |
| `RunEvidence.artifact-overwrite.cfg` | `UniqueArtifactNames` | Two processes count the same artifacts and copy to the same name. The second copy replaces the first. | Main before #44 |
| `RunEvidence.result-to-start-run.cfg` | `ReportHasEveryResult` | A check writes its result to the run it read when it started. `va report --close` closes that run while the command runs, and the result lands in it after its report. | Main before #76 |
| `RunEvidence.close-unlocked.cfg` | `ReportHasEveryResult` | Check results take the lock, but `va report --close` reads the entries and only then takes the lock to start the next run. A result written in between lands after the report. | Seeded, to show why the close holds the lock throughout |
| `RunEvidence.note-during-close.cfg` | `ReportHasEveryEntry` | A note reads `CURRENT` without the lock, `va report --close` writes the report and starts the next run, and the note lands in the closed run. | Main before the note lock |
| `RunEvidence.order-on-main.cfg` | pass | Main before #44 kept one client's entries in order, because a client's count of entry files only grows. | Confirms old main |
| `RunEvidence.time-only-names.cfg` | `EntryOrder` | Entry files named by time and a random id alone. One client records two entries in the same millisecond, and they can come back in either order. | Seeded, to show why entry files carry a sequence number |
| `RunEvidence.close-empty.cfg` | `FollowUpReportsEvidence` | A second `va report --close` right after a close reports the new, empty run, adds its gap there, and closes it, so publish would push a report with no results. | Main before this fix |
| `RunEvidence.artifact-replaced.cfg` | `ArtifactsKept` | Two processes copy to the same artifact name, and the second copy replaces the bytes the first entry points at. | Main before #44 |

## Bounds

- RegistryWrites: two check ids, two commands, two kinds (regular and repro), and three processes with one call each, or two with two calls each. Any process may die at any step. The check's `expect` and the covered content the proof records are not modeled.
- RunEvidence: one artifact label. Two processes with three calls each for notes, artifacts, and new runs, and with two calls each once check results and closes are in. No crashes.

Symmetry over processes keeps each config under ten seconds.

## What this proves, and what it does not

TLC proves the models, not the TypeScript. The concurrency tests in `test/` tie them to the code: they run real parallel processes against a temp repo.

Not modeled:

- Clock skew and pid reuse. A lock counts as stale only when its owner's pid is not running on this host. A reused pid, or a lock from another host on a shared disk, looks alive, so the waiter times out with an error instead of breaking it. That is safe, but not live. The model has no clock either: a waiter may give up at any point (the overall bound), and the stuck-holder error is allowed once the holder its clock started on still holds the lock.
- A process that dies after creating the lock file but before writing its pid into it. The code treats an empty lock older than a few seconds as stale. The model has no clock.
- A breaker lock left by a process that died while breaking. Waiters then time out with an error that names the files to delete.
- `va new-run` closes a run without writing a report, so nothing checks what lands in that run afterwards. `NoLostEntry` allows it, since the close was on purpose.
- The `--not-verified` and `--finding` notes that `va report` writes, under its lock, before it reads the entries.
- Random-name collisions: run ids share a second and two random bytes, and entry ids use three random bytes.
- Power loss. Nothing calls `fsync`.
