# can-fail

`CanFail.tla` models `va can-fail` as `src/core/canFail.ts` implements it. Each action names the function it stands for and the step it logs. `test/spec-refs.test.ts` (check `can-fail-spec-refs`) fails when a named function or step no longer exists, so the names cannot drift the way line numbers did.

## What the model covers

A run takes the lock and restores what killed runs left broken. It reads each file its break touches once, works out the break from those bytes, and backs them up. Then it runs the check, records the snapshots in the lock, applies the break, runs the check again, and restores the files. Once the restore settles every file, it rewrites its generation so the lock no longer records a break: a kill while it runs the check once more on the restored files and writes its evidence leaves nothing to restore. Then it releases the lock. `va restore` takes the lock, restores, and releases it.

The lock is a series of generation files, `.verify/can-fail.lock/<n>.json`. The highest one is the lock. To take it, a run:

1. lists the generations and reads the highest, n;
2. refuses if n's owner is still active: released runs are not, and in the same process (an MCP server) only runs in progress are, while other processes must be alive;
3. creates n+1 by hard-linking a complete file, which fails if n+1 exists;
4. lists again and backs off if a generation above n+1 exists;
5. restores the files of any older generation whose break may be on disk, then deletes it.

Releasing marks the generation done instead of deleting it, so the highest generation never goes away.

Check runs share the repo with can-fail: `va run`, `va affected --run`, `va same`, and the MCP tools `run_check`, `run_affected_checks`, and `check_determinism`. A check run must never run its command while a break is on disk, or the result it records is about the break. The two sides take turns:

1. A check run writes a file into `.verify/can-fail.lock/checks/`, then reads every lock generation. It refuses if a can-fail run or `va restore` is active, or if a killed run left its break on disk. Otherwise it runs its commands, records the result, and deletes its file. `va affected --run` keeps one file for all the checks it runs, so a can-fail run cannot start between two of them.
2. A can-fail run takes the lock, then lists those files before it reads any file of the repo. It waits while a live check run is listed, and deletes the file of one whose process is gone. It gives up and releases the lock once a check run outlives its own timeouts.

Each side writes its own file before it reads the other's, so at least one of them sees the other: the check run refuses, or can-fail waits for it.

Writes check hashes in both directions:

- The break is written only over the bytes and mode the snapshot holds. If a file changed during the clean pass, its content or only its mode, the run stops, undoes what it already wrote, and reports the file. The models treat a mode change as one more edit. A file that still holds the break but got another mode meanwhile gets its original bytes back with that new mode.
- A restore writes only over the bytes the break wrote. A file that holds anything else is left as it is, and the run reports where the backup is.
- A run restores only the files it wrote its break to. A file the break never reached is left alone even when it holds the break's bytes: `git switch` to the ref that `--against` puts back, or `git stash`, writes exactly those bytes.

The environment can act between any two steps:

- SIGKILL a process. No handler runs.
- SIGINT, SIGTERM, or SIGHUP a process while it waits on the broken pass. The handler stops the check's process group, waits for the check to exit, restores the files, releases the lock, and exits. In an MCP server that runs can-fail in several repos at once, the one handler does this for every run before the process exits; the model has one repo, so `test/canfail-signal.test.ts` covers that case.
- Start another run, `va restore`, or a check run, in its own process or as another tool call in the same MCP server.
- Edit a file, or put back its original, the way a person or another agent would. With `EditsMatchBreak`, the edit can also be the exact bytes a run's break writes, to a file that run has not written.

File contents are tokens: the original, a run's break, or the Nth edit. Two tokens are equal exactly when their sha256 hashes would be. An edit that writes a break's bytes is that break's token, so the properties count a file as holding a break only while its bytes are not the person's own version (`BreakOn`). A file can also be absent, so the model covers breaks that create files.

Each file read, write, or delete is one atomic step, and so is each lock-file operation: a listing, a read, a link, a rename, a delete. The code writes a file to a temporary name and renames it into place, so a kill never leaves it half written. Code that runs synchronously between two awaits is several steps in the model, so the model allows more interleavings than one Node process can produce. Safety results still hold for the real code. A violation needs a trace check against the code before you call it a bug: each bug listed below has a failing test.

## Properties

| Property | Meaning |
| --- | --- |
| `NoLostContent` | Once no run is active and a recovery has finished after every killed run, each file holds its original bytes or the person's latest edit. |
| `OneBreakAtATime` | At most one run's break is on disk. |
| `PassesIsolated` | A run's clean or broken pass never runs while another run's break is on disk. Otherwise the verdict describes the wrong break. |
| `ChecksIsolated` | A check run's command never runs while a can-fail break is on disk, so the result it records is about the code. |
| `SafeRecovery` | No restore overwrites content that its own run's break did not write. |
| `RecoverOnlyDead` | Recovery never restores the files of a run that is still running. |
| `OneHolder` | At most one running agent holds the lock. |
| `GensBounded` | The model's generation numbers are enough, so the bound hides nothing. |

## Configs

`npm run formal` runs every config. A config's first line says what TLC must report. A config that expects a violation checks only `TypeOK` and that property: TLC runs several workers, so when two properties break at the same depth it could report either one.

Every config has 2 files (one absent at the start) and at most 1 interrupt. Edits never match a break's bytes except in the configs that say so. Check runs appear only in the configs that name them.

| Config | Agents | Environment | Expect | What it shows |
| --- | --- | --- | --- | --- |
| `CanFail.cfg` | 1 run, 2 restores | 2 kills, 2 edits | pass | Kills, interrupts, and edits or reverts at any step lose nothing. |
| `CanFail.two-runs.cfg` | 2 runs, 1 restore | 1 kill, 1 edit | pass | Two CLI runs in one repo. On main this config lost a break and ran checks against the other run's break. |
| `CanFail.mcp-parallel-calls.cfg` | 2 runs in one process, 1 restore | 1 kill, 1 edit | pass | Two MCP tool calls in one server. On main the second call undid the first call's break mid-check. |
| `CanFail.four-agents.cfg` | 2 runs, 2 restores | 1 kill | pass | The lock races below need four agents to show. |
| `CanFail.lock-after-clean-pass.cfg` | 2 runs, 1 restore | 1 kill | `PassesIsolated` | Seeded bug, and the code on main: the lock is taken after the clean pass. |
| `CanFail.owner-check-by-pid-only.cfg` | 2 runs in one process, 1 restore | 1 kill | `RecoverOnlyDead` | Seeded bug, and the code on main: a lock held by this process counts as abandoned. |
| `CanFail.lock-check-not-atomic.cfg` | 2 runs, 1 restore | 1 kill | `OneHolder` | Seeded bug: a generation is written without checking that it is new. |
| `CanFail.create-skips-recheck.cfg` | 2 runs, 1 restore | 1 kill | `OneHolder` | Seeded bug, found by TLC in the first draft of this lock: without step 4, a run that listed before a newer run cleaned up recreates an old generation and takes the lock beside the holder. |
| `CanFail.release-deletes-lock.cfg` | 2 runs, 2 restores | 1 kill | `OneHolder` | Seeded bug: releasing deletes the generation, so the highest generation can disappear and its number can be taken twice. |
| `CanFail.takeover-ignores-owner.cfg` | 1 run, 2 restores | 2 kills | `RecoverOnlyDead` | Seeded bug: a run takes over the lock without checking its owner. |
| `CanFail.release-before-restore.cfg` | 1 run, 2 restores | 2 kills | `NoLostContent` | Seeded bug: the lock is released before the restore. |
| `CanFail.journal-after-break.cfg` | 1 run, 2 restores | 2 kills | `NoLostContent` | Seeded bug: the snapshots are recorded in the lock after the break. |
| `CanFail.restore-skips-hash-check.cfg` | 1 run, 2 restores | 2 kills, 1 edit | `SafeRecovery` | Seeded bug, and the code on main: the restore writes the old bytes over an edit made mid-run. |
| `CanFail.break-skips-hash-check.cfg` | same | same | `NoLostContent` | Seeded bug, and the code on main: the break is written over an edit made during the clean pass, and the restore then puts back the bytes from before the edit. |
| `CanFail.checks.cfg` | 1 run, 1 restore, 2 check runs: one in its own process, one in the run's MCP server | 1 kill | pass | A check run that starts before, during, or after a run, in another process or as another tool call, never runs against a break. |
| `CanFail.checks-two-runs.cfg` | 2 runs, 1 check run | 1 kill | pass | A check run meets a killed run's break on disk, its recovery by the other run, and that run's own break. |
| `CanFail.check-only-at-start.cfg` | 1 run, 1 check run | none | `ChecksIsolated` | Seeded bug, and the code on main: a check run reads the lock once when it starts and registers nothing, so a can-fail run that starts later plants its break under it. |
| `CanFail.same-never-checks.cfg` | 1 run, 1 check run | none | `ChecksIsolated` | Seeded bug, and `va same` on main: the check run neither registers nor reads the lock. |
| `CanFail.register-after-lock-check.cfg` | 1 run, 1 check run | none | `ChecksIsolated` | Seeded bug: the check run reads the lock first and registers after. A can-fail run that takes the lock between the two steps lists no check run, and the check run saw no lock. |
| `CanFail.check-then-write.cfg` | same | same | `SafeRecovery` | Known gap. The code hashes a file and then renames over it. An edit that lands between those two calls is overwritten. The window is two system calls wide. |
| `CanFail.edit-matches-break.cfg` | 2 runs, 1 restore | 2 edits that may be a break's bytes, 1 interrupt | pass | Someone writes a break's bytes to a file the break has not written, as `git switch` or `git stash` can, at any step. The restore leaves it as they left it. |
| `CanFail.restore-all-snapshots.cfg` | 1 run | 1 such edit | `NoLostContent` | Seeded bug, and the code on main: the restore went over every snapshot, so a `git switch` during the clean pass was undone. |
| `CanFail.kill-while-breaking.cfg` | 1 run, 1 restore | 1 kill, 1 such edit | `NoLostContent` | Known gap. The lock records every snapshot before the first file is written. A run killed partway through writing the break leaves files it never reached in the lock, and if someone writes the break's bytes to one of them before recovery, recovery puts the old bytes back. The window is the loop that writes the break, a few renames wide. |

## Repositories inside other repositories (`CanFailRepos.tla`)

A folder can hold another repository: a submodule, a clone or worktree inside the repo, or outside git a subfolder where va ran on its own. Each keeps its own lock in its own `.verify`, and a check in either can read the files of both: a superproject's tests import the submodule's code, and a test in the subfolder can read the files above it. `CanFailRepos.tla` models two such folders, Outer and Inner. It takes each lock as one step, as `CanFailCore.tla` does, and checks how the two find and see each other.

1. A run breaks only files of its own repository (`assertOwnFiles`). It refuses a file under a submodule (a gitlink in the index, checked out or not), under a folder that holds `.git`, inside a `.git` folder, or outside git under a subfolder with its own `.verify`.
2. An agent writes its own file first, its lock generation or its check-run record, and only then looks for the other folder (`relatedRoots`).
3. Looking up is a few `lstat` calls. An agent finds each folder above it whose lock folder exists, and leaves a pointer to its own folder in that lock folder: the empty folder `nested/to/<path>/.va-root`.
4. Looking down reads the mark, the empty folder `nested/walked`, then those pointers. An agent that did not see the mark also walks the folders below for lock folders made before its own, leaves a pointer for each, and then writes the mark. Every agent after that reads the pointers only. The order matters: a walker writes its pointers before its mark, so pointers read after the mark include them.
5. A check run refuses while its own folder or one it found has a live can-fail run or a break on disk (`assertNoBreakOnDisk`). A can-fail run refuses on the same (`assertRootClear`), then waits for the check runs of its own folder and the ones it found (`waitForCheckRuns`).

Each side writes before it reads, as in one folder. If an agent in Inner looks up before Outer has a lock folder, the agent in Outer that makes it walks after that, and finds Inner's lock folder.

| Property | Meaning |
| --- | --- |
| `ChecksIsolated` | A check's command never runs while a break is on disk in either folder. |
| `PassesIsolated` | A can-fail run's clean or broken pass never runs while another run's break is on disk in either folder. |
| `NoLostContent` | Once no agent is running and none was killed, every file holds its original bytes. |

| Config | Agents | Expect | What it shows |
| --- | --- | --- | --- |
| `CanFailRepos.cfg` | a run and a check run in each folder, 1 kill | pass | Every order of the steps keeps checks and passes apart. |
| `CanFailRepos.two-checks.cfg` | a run and two check runs in Outer, a check run in Inner | pass | The agent that walks and the agents that read its pointers. |
| `CanFailRepos.killed-inner.cfg` | a run in Inner, two check runs in Outer, 1 kill | pass | A killed run's break in Inner, found by whichever check run walks or reads the pointer. |
| `CanFailRepos.on-main.cfg` | a run in Outer, a check run in Inner | `ChecksIsolated` | Seeded bug, and the code on main: the run in the superproject breaks a submodule file, and nobody looks at the other folder. |
| `CanFailRepos.on-main-runs.cfg` | a run in each folder | `NoLostContent` | Seeded bug, and the code on main: the second run snapshots the first run's break as the original and puts it back. |
| `CanFailRepos.own-root-only.cfg` | a run and a check run in each folder | `ChecksIsolated` | Seeded bug: runs keep to their own files, but nobody looks at the other folder. |
| `CanFailRepos.find-first.cfg` | same | `ChecksIsolated` | Seeded bug: an agent looks for the other folder before it writes its own file. |
| `CanFailRepos.no-walk.cfg` | a run in Outer, a check run in Inner | `ChecksIsolated` | Seeded bug: Outer reads pointers and never walks, so it misses a check that started before Outer had a lock folder. |
| `CanFailRepos.mark-before-walk.cfg` | a run and a check run in Outer, a check run in Inner | `ChecksIsolated` | Seeded bug: the mark goes in before the walk's pointers. |
| `CanFailRepos.pointers-before-mark.cfg` | a run in Inner, two check runs in Outer, 1 kill | `ChecksIsolated` | Seeded bug, and the first draft of this change: an agent reads the pointers before the mark. It reads none, another agent walks and writes the mark, and the first skips its walk. A review found it; the first draft of this model read both in one step and could not show it. |
| `CanFailRepos.drain-own-only.cfg` | a run and a check run in each folder | `ChecksIsolated` | Seeded bug: a can-fail run waits only for the check runs of its own folder. |
| `CanFailRepos.ignore-other-lock.cfg` | a run in each folder | `PassesIsolated` | Seeded bug: a can-fail run never reads the other folder's lock, so both break at once. |

`test/canfail-nested-repos.test.ts` ties the model to the code with a superproject and a submodule. The checks `can-fail-own-files` and `can-fail-nested-repos` run its two halves. It refuses breaks of a submodule file, a nested clone's file, a file in a `.git` folder, and outside git a file in a subfolder with its own `.verify`. It shows a check in either folder refusing while the other has a break on disk, also after a killed run until `va restore --repo lib`. It shows a can-fail run in either folder waiting for a check already running in the other, before and after the superproject's walk. It pauses one check run between reading the mark and the pointers while another walks (`VA_PAUSE=nested-pointers@<file>`), and it skips a pointer whose folder became a file. It ignores a lock the repo commits in a folder laid out as a bare repository, which git started there takes for a repository of its own. On main all but the three control tests fail.

What it does not establish:

- The walk reads at most 20,000 folders and skips the folders tools write, such as `node_modules` and `.venv`, but not `vendor` or `third_party`. A lock folder past that limit, made before the folder above had a lock folder, is missed until a run there leaves its pointer.
- A folder above that va cannot write to gets no pointer. A run there then finds this repo only by its own first walk.
- A va from before this change leaves no pointers.
- Pointers are never removed: a pointer whose folder is gone, became a file, or no longer holds a lock, is skipped. Removing one could race with the run that writes it again. Pointers and the mark are empty folders, so git commits none of them, even where the repo's own ignore rules would let it.
- A folder inside a git repository that is not its own top folder is no root: va there uses the repository's top folder, so a lock folder in it is ignored.
- A lock folder that git tracks, or that is a link, is ignored there as it is everywhere.

## Tests that tie the model to the code

- `test/canfail-edits.test.ts` (check `can-fail-edits`) edits a file during the clean pass and during the broken pass of a real run. Both times the edit survives. On main both tests fail: the restore writes the original over the edit. It also runs `git switch` to the `--against` ref during the clean pass, and writes the break's own bytes to a file the break has not reached (check `can-fail-written-only`). The run stops and leaves both as they are. Before the restore went over only the files the break wrote, both tests failed: the restore put the branch's version back.
- `test/canfail-concurrency.test.ts` (check `can-fail-concurrency`) starts two real CLI runs in one repo and kills one. It also runs two runs in one process, as two MCP tool calls would. A killed run's break is restored before the next run starts, and `va restore` refuses while a run is live. On main, the first test ends with `b.txt` holding the break after `va restore` says "Nothing to restore", and the second ends with `ENOENT` on the lock.
- `test/canfail-trace.test.ts` (check `can-fail-trace`) records the steps real processes take and keeps them in `CanFailTraces.tla`, which `npm run formal` checks against the model. See "Trace validation" below.
- `test/canfail-check-overlap.test.ts` (check `can-fail-check-overlap`) starts `va run`, `va affected --run`, and `va same` before a can-fail run, in the same process and in separate ones. can-fail waits for each, so the check records a result on the real code. It also shows `va same` refusing during a live break and after a killed run left one, and a killed `va run` not holding can-fail up. On main every one of these fails.
- `test/canfail-crash.test.ts` (check `can-fail-crash`) kills the real CLI with SIGKILL at each of the 21 steps of a run and the 11 steps of a recovery; see the table below. The break edits one file, deletes one, and creates one. After each kill, every file holds its original bytes or the break's. After the next `va restore` or can-fail run, every file has its original sha256, no temporary file is left, and every lock generation is released. It also interrupts a run with SIGTERM, kills the handler halfway, and replays the race behind `CanFail.create-skips-recheck.cfg` with real processes.
- `test/canfail-signal.test.ts` (check `can-fail-signal`) also stops a run with SIGINT and with SIGKILL while it runs the check once more on the restored files. The lock records no break, so an edit made afterwards is kept, `va run` runs, and `va restore --original` finds nothing to restore. Before the `settled` step, the generation still said "breaking", `va run` refused, and `va restore --original` wrote the old bytes over the edit.
- `test/canfail-stale-lock.test.ts` (check `can-fail-stale-lock`) leaves a killed run's lock under another hostname, as a container would. `va restore`, `va restore --original`, `va run`, and can-fail each refuse and name the lock file, its owner, and the `--force-stale` command, which then restores the file. A lock whose pid a new process took is recovered without it. `--force-stale` refuses a run that is still running here and a lock whose backup is missing. A check-run record from another host makes can-fail name it while it waits, and `--force-stale` clears it. It also moves a repo after a run was killed: the lock records each backup relative to the repo, so `va restore` finds it at the new place, and a lock that recorded absolute paths, as va did before, is read against the new place too. A lock whose backup is outside `.verify/runs` is refused, and while a file still holds the break the message says to put it back before deleting the lock.
- `test/proof.test.ts` covers recovery from a lock generation left by a killed run and from a lock file left by version 0.1.0. Recovery restores a file that holds the break and leaves a file someone changed since. It also covers a patch that creates and deletes files, and a file's mode surviving the break and the restore.

## Crash injection

`step()` in `canFail.ts` marks each point that matches a model action. Two environment variables act on those points; neither is set in normal use. `VA_FAULT=<step>[#n]` makes `va` SIGKILL itself the nth time it reaches the step. `VA_PAUSE=<step>[#n]@<file>` makes it write `<file>.paused` and wait until `<file>` exists.

| Step | Model action |
| --- | --- |
| `listed` | `List` |
| `read` | `Read` |
| `created` | `Create` |
| `rechecked`, `backed-off` | `Verify` |
| `recover-file` | `RecoverFile` |
| `deleted-generation` | `Recover` or `RecoverDelete`, deleting a generation |
| `drained` | `DrainRead`, once no check run is left to wait for |
| `snapshot` | `Snapshot` |
| `clean-pass` | `CleanPass` |
| `journal` | `Journal` |
| `break-file`, `break-stopped` | `ApplyBreak` |
| `broken-pass` | `BrokenPass` |
| `restore-file` | `Restore` |
| `settled` | `RestoreDone`; in `CanFailCore.tla`, `Settle` |
| `signal-file` | `SigRestore` |
| `released` | `Release` or `SigExit` |
| `temp-written` | inside one file write. The model writes a file in one step; the code writes a temporary file and renames it, and this step falls between the two. |

## Trace validation

The code writes every step it takes to `trace.ndjson` in the run's backup directory under `.verify/runs/`. `va restore` writes `restore-<id>.trace.ndjson` in the current run's directory. Each line is a step from the table above, with the file it acted on and, for a restore, what it found: the break, the original, or something else.

`CanFailTrace.tla` asks TLC whether a trace is a behavior of `CanFail`. The agent that wrote the trace takes exactly the traced steps, in order. Between them, every other agent may act and other processes may be killed. That agent may also take the few steps the code does not log, such as ending the restore loop. A person's edits are observed: the test that records a trace is the only editor, and it appends an `edit` line at the moment it edits. Edits therefore happen only where the trace has them. `TraceNotFinished` is violated exactly when TLC matches the whole trace, so each trace config expects that violation. A trace the model cannot produce leaves TLC with nothing to report, and the run fails.

This follows the trace validation approach of Cirstea, Kuppe, Merz, and others: constrain the spec to the trace and let TLC search for the unlogged steps. A checker written in TypeScript would be a second copy of the transition relation and could drift from the spec. This way the traces are checked against the same `CanFail.tla` that TLC checks for the properties.

`test/canfail-trace.test.ts` (check `can-fail-trace`, lane unit) runs eight scenarios with real `va` processes. It renders their traces into `CanFailTraces.tla` and one `CanFailTraces.<scenario>.cfg` each, and fails if they differ from the committed files:

| Scenario | What the process does |
| --- | --- |
| `run` | A run whose patch edits, deletes, and creates a file. |
| `killed` | The same run, killed after its broken pass. |
| `restore-after-kill` | `va restore` after that kill. |
| `interrupted` | SIGTERM during the broken pass. |
| `edit-during-break` | Someone edits the file while the break is applied; the restore keeps the edit. |
| `edit-during-clean-pass` | Someone edits the file during the clean pass; the break stops. |
| `refused` | A second run while the first holds the lock. |
| `backed-off` | The lock race from `CanFail.create-skips-recheck.cfg`, replayed with three processes. |

`npm run formal` then checks each recorded trace against the model. A change to the steps the code takes fails the unit test first. Recording the new traces with `npx vitest run test/canfail-trace.test.ts -u` makes the formal check judge them.

Trace validation shows that these eight runs are behaviors of the model. It does not show that every run of the code is one.

## Unbounded proof

TLC checks `CanFail.tla` only within the bounds in each config. `CanFailCoreProof.tla` proves the core of the no-lost-content argument with TLAPS for any number of files, runs, and file versions. `node specs/can-fail/prove.mjs` checks the proof (check `formal-can-fail-proof`, lane formal).

The proof is about `CanFailCore.tla`. It keeps these parts of `CanFail.tla`: the journal written before the break, the hash-checked break and restore, the journal cleared once the restore has put every file back while the run still holds the lock, recovery of a dead run's journal file by file, kills at any step, and edits at any step. It replaces the generation lock with one atomic step: a run takes the lock only when no live run holds it, and it restores every dead run's journal before it reads a file. `CanFail.tla` checks, within its bounds, that the generation lock in `canFail.ts` behaves that way (`OneHolder`, `RecoverOnlyDead`).

TLAPS proves that `Inv` holds in the initial state and is kept by every step, so it holds in every reachable state. Three properties follow from it:

- `NoLostContent`: once no journal records a break, every file holds the person's version, either the original or their latest edit.
- `Recoverable`: a file that differs from the person's version holds some run's break. That run's journal records the break and holds the person's version as the snapshot.
- `SafeRestore`: every write a restore makes, in a run or in recovery, writes the person's version.

`CanFailCore.cfg` also runs the core through TLC with 2 files, 2 runs, and 2 versions. That checks quickly that the spec and the invariant agree before TLAPS runs.

The core's runs restore every file their break touches; the code and `CanFail.tla` restore only the files the break was written to. In the core no edit holds a break's bytes, so a file the break never reached never holds that break, and both restore the same files. `CanFail.tla` checks the case where an edit does hold them (`CanFail.edit-matches-break.cfg`).

The proof does not cover:

- the generation lock itself, which only TLC checks, within bounds;
- the gap between the hash check and the rename, because the core treats each write as atomic;
- liveness, such as whether recovery ever happens; the proof says what holds once it has;
- the TypeScript, which the crash and trace tests tie to `CanFail.tla`.

`prove.mjs` installs TLAPS 1.5.0 under `~/.cache/verifyanything/` when `tlapm` is not on PATH, and it checks the installer's SHA-256 first. It runs only on Linux x86_64 unless you put your own `tlapm` on PATH. A busy machine can make a prover time out on a step it proves when idle. `TLAPS_STRETCH` multiplies the timeouts; the default is 4.

## What this does not establish

- TLC checks the model only within the bounds above. The unbounded proof covers the core, not the generation lock. Neither proves anything about the TypeScript directly.
- The hash check and the rename are two system calls. An edit between them is lost; `CanFail.check-then-write.cfg` shows the trace.
- A run killed while it writes the break leaves every snapshot in the lock, so recovery cannot tell a file the break never reached from one it did. Someone who writes the break's bytes to such a file before recovery loses that write; `CanFail.kill-while-breaking.cfg` shows the trace. A run that is not killed restores only the files it wrote.
- An edit to a break's exact bytes on a file the break did write cannot be told from the break by any hash, so neither the model nor the code tries.
- The model's owner check is exact: it knows which processes are down. The code's errs toward "still running":
  - Each lock generation and check-run record holds its process's start time (from /proc on Linux, from `ps` elsewhere). A new process that takes a dead run's pid, such as pid 1 in a restarted container, has another start time, so it does not look like the owner. Where va can read no start time, a reused pid looks alive and the lock looks held. PID reuse itself is not modeled.
  - A zombie, a process that was killed or exited but that its parent has not reaped, counts as gone. It still answers `kill(pid, 0)` and keeps its start time, but it runs no code, and `kill -9` cannot remove it. va reads its state from /proc on Linux and from `ps` elsewhere. `test/canfail-stale-lock.test.ts` (check `can-fail-zombie`) leaves a killed can-fail run and a killed `va run` as zombies: `va restore` puts the break back, and can-fail does not wait for the record.
  - A lock or check-run record written under another hostname always looks active, because va can't see that host's processes. The common case is a container with its own hostname and the repo mounted from this machine, not only a shared network drive.
  - In both cases va refuses, or can-fail waits, and the message names the file, what va knows about its owner, and the command `va restore --force-stale <file>`. The person runs it once they know the process is gone. It refuses a process va can see running on this machine, and a lock whose backups are missing or do not match, and it changes nothing then. Otherwise it marks the generation abandoned, which the model counts as its process being down, and restores as `va restore` does. If the person is wrong and the run is live, `CanFail.takeover-ignores-owner.cfg` shows what can go wrong.
- IO errors are not modeled: no failed writes and no full disk. In the code, a failed restore marks the generation failed so the next run tries again.
- A file that holds neither its original nor the break after a restore is left as it is, as the model requires. The code then keeps the generation, marked failed, so checks and the next can-fail run refuse until the person runs `va restore --original` or `va restore --keep`. `--original` writes the backup over the file only after the person chose; the model counts that as the person's own edit back to the original.
- A lock file from version 0.1.0 does not record what the break wrote. Recovery restores files that the break deleted and reports the others with their backup path instead of overwriting them.
- The check command's own writes to the files it breaks count as edits. can-fail leaves them in place. The model cannot tell those writes from a person's, so it does not show why the signal handler stops the check before it restores: a check still running could write the break back over the restored bytes, and the model would count that as a person's latest edit. `test/canfail-signal.test.ts` (check `can-fail-signal`) covers it with a check that ignores SIGINT and SIGTERM and keeps rewriting a covered file.
- Folders are not modeled. A break that creates a file records how many folders above it did not exist, and every restore removes those folders again while they are empty. `test/canfail-against.test.ts` covers a patch that makes two folders and `--against` bringing back a folder the branch deleted.
- File modes and symlinks are not modeled. The code copies the mode onto every file it writes, and puts back a break that changed only the executable bit. A symlink is snapshotted as its target and restored as a symlink, never written through. Each backup gets its file's permissions, and is private while it is written, so a backup of a 0600 file is 0600 too; `test/proof.test.ts` (check `can-fail-backup-mode`) runs under a umask of 002 and fails if a backup of a private file is readable by others.
