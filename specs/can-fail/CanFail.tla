------------------------------ MODULE CanFail ------------------------------
(***************************************************************************)
(* `va can-fail` as src/core/canFail.ts implements it at commit adc084c.  *)
(*                                                                         *)
(* A run snapshots the files its break touches, runs the check, writes    *)
(* .verify/can-fail.lock, applies the break, runs the check again, puts   *)
(* the files back, and deletes the lock.  The next run, or `va restore`,  *)
(* reads a lock left behind by a killed run and puts its files back.      *)
(*                                                                         *)
(* The environment acts between any two steps: it kills a process with    *)
(* SIGKILL, interrupts one with SIGINT or SIGTERM, starts another run or  *)
(* `va restore`, or edits a file the way a person or another agent would. *)
(*                                                                         *)
(* Each action names the function and the lines of canFail.ts it models.  *)
(* File contents are tokens: the original, a run's break, or an edit.     *)
(* Two tokens are equal exactly when sha256 would say the bytes are.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Files,          \* files a break may touch
    Missing,        \* files that do not exist at the start; a break creates them
    Runs,           \* can-fail runs: `va can-fail` or check_can_fail MCP tool calls
    Restorers,      \* `va restore` or restore_interrupted_break MCP tool calls
    SharedProcess,  \* agents that are tool calls in one MCP server process; the rest each have their own
    Server,         \* the id of that MCP server process
    Nobody,         \* a placeholder owner
    MaxEdits,       \* edits the person or another agent makes while can-fail is busy
    MaxKills,       \* SIGKILLs the environment sends
    MaxInterrupts,  \* SIGINTs or SIGTERMs the environment sends
    \* Seeded bugs.  All FALSE is the code as it is.
    LockAfterBreak,       \* the lock is written after the break is applied
    UnlockBeforeRestore,  \* the lock is deleted before the files are restored
    RecoveryIgnoresOwner  \* recovery restores files even while the lock's process is alive

ASSUME Missing \subseteq Files /\ SharedProcess \subseteq Runs \cup Restorers
ASSUME MaxEdits \in Nat /\ MaxKills \in Nat /\ MaxInterrupts \in Nat

Agents == Runs \cup Restorers
ProcOf(a) == IF a \in SharedProcess THEN Server ELSE a
Procs == {ProcOf(a) : a \in Agents}

\* File contents.  Every token has the same fields so TLC can compare any two.
Orig == [k |-> "orig", r |-> Nobody, n |-> 0]
Absent == [k |-> "absent", r |-> Nobody, n |-> 0]
Brk(r) == [k |-> "break", r |-> r, n |-> 0]
EditC(n) == [k |-> "edit", r |-> Nobody, n |-> n]
Content == {Orig, Absent} \cup {Brk(r) : r \in Runs} \cup {EditC(n) : n \in 1..MaxEdits}

NoSnap == [f \in {} |-> Orig]
NoLock == [owner |-> Nobody, proc |-> Nobody, snaps |-> NoSnap]

\* Steps after which an agent does nothing more.
Final == {"done", "aborted", "exited", "never"}

VARIABLES
    disk,         \* [Files -> Content]: what each file holds now
    truth,        \* ghost [Files -> Content]: the original, or the person's latest edit
    lock,         \* .verify/can-fail.lock: NoLock or the last lock written
    pc,           \* [Agents -> step]
    tgt,          \* [Runs -> SUBSET Files]: the files each run's break touches, fixed at the start
    snap,         \* [Runs -> snapshot]: each run's snapshots, held in memory and as backup files
    todo,         \* [Agents -> SUBSET Files]: files left in the loop the agent is in
    seen,         \* [Agents -> lock]: the lock recovery read
    deadAtRead,   \* ghost [Agents -> SUBSET Agents]: agents already dead when this agent's recovery read the lock
    covered,      \* ghost SUBSET Agents: dead agents that a recovery started after their death has finished for
    down,         \* SUBSET Procs: processes that were killed or have exited
    edits, kills, interrupts,
    clobbered,    \* ghost: a restore overwrote content its run's break did not write
    restoredLive  \* ghost: recovery restored the files of a run that was still running

vars == <<disk, truth, lock, pc, tgt, snap, todo, seen, deadAtRead, covered, down,
          edits, kills, interrupts, clobbered, restoredLive>>

DeadNow == {a \in Agents : pc[a] = "dead"}
Running(a) == pc[a] \notin Final \cup {"idle", "dead"}
ProcAlive(p) == p \notin down
AfterRecovery(a) == IF a \in Runs THEN "snapshot" ELSE "done"

Init ==
    /\ disk = [f \in Files |-> IF f \in Missing THEN Absent ELSE Orig]
    /\ truth = disk
    /\ lock = NoLock
    /\ pc = [a \in Agents |-> "idle"]
    /\ tgt \in [Runs -> SUBSET Files \ {{}}]
    /\ snap = [r \in Runs |-> NoSnap]
    /\ todo = [a \in Agents |-> {}]
    /\ seen = [a \in Agents |-> NoLock]
    /\ deadAtRead = [a \in Agents |-> {}]
    /\ covered = {}
    /\ down = {}
    /\ edits = 0 /\ kills = 0 /\ interrupts = 0
    /\ clobbered = FALSE
    /\ restoredLive = FALSE

(***************************************************************************)
(* restoreSnapshots, canFail.ts:118-136, for one file.  It writes the      *)
(* backup (or deletes a file that did not exist) without looking at what   *)
(* the file holds now.  Its sha256 check runs after the write, so it only  *)
(* catches a write that failed.                                            *)
(***************************************************************************)
RestoreWrite(f, v, owner) ==
    /\ disk' = [disk EXCEPT ![f] = v]
    /\ clobbered' = (clobbered \/ disk[f] \notin {v, Brk(owner)})

(***************************************************************************)
(* recoverInterruptedBreak, canFail.ts:139-150.  checkCanFail calls it     *)
(* first (line 189); so does `va restore` (cli.ts:462-466).               *)
(***************************************************************************)

\* Lines 141-147: read the lock, refuse if its process is alive and is not this one, else restore.
RecoverRead(a) ==
    /\ pc[a] = "idle"
    /\ IF lock = NoLock
         THEN \* Line 142: nothing to restore.
              /\ pc' = [pc EXCEPT ![a] = AfterRecovery(a)]
              /\ covered' = covered \cup DeadNow
              /\ UNCHANGED <<seen, todo, deadAtRead>>
       ELSE IF ~RecoveryIgnoresOwner /\ lock.proc # ProcOf(a) /\ ProcAlive(lock.proc)
         THEN \* Lines 144-145: another live process holds the lock.
              /\ pc' = [pc EXCEPT ![a] = "aborted"]
              /\ UNCHANGED <<seen, todo, deadAtRead, covered>>
       ELSE \* Line 143 read the lock; line 147 restores its snapshots.
              /\ seen' = [seen EXCEPT ![a] = lock]
              /\ todo' = [todo EXCEPT ![a] = DOMAIN lock.snaps]
              /\ deadAtRead' = [deadAtRead EXCEPT ![a] = DeadNow]
              /\ pc' = [pc EXCEPT ![a] = "recover"]
              /\ UNCHANGED covered
    /\ UNCHANGED <<disk, truth, lock, tgt, snap, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Line 147: restoreSnapshots on the lock it read, one file per step.
RecoverFile(a) ==
    /\ pc[a] = "recover"
    /\ \E f \in todo[a] :
         /\ RestoreWrite(f, seen[a].snaps[f], seen[a].owner)
         /\ todo' = [todo EXCEPT ![a] = @ \ {f}]
    /\ restoredLive' = (restoredLive \/ Running(seen[a].owner))
    /\ UNCHANGED <<truth, lock, pc, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts>>

\* Line 148: unlinkSync deletes whatever lock is there now.  If none is, it throws.
RecoverUnlock(a) ==
    /\ pc[a] = "recover"
    /\ todo[a] = {}
    /\ IF lock = NoLock
         THEN /\ pc' = [pc EXCEPT ![a] = "aborted"]
              /\ UNCHANGED <<lock, covered>>
         ELSE /\ lock' = NoLock
              /\ covered' = covered \cup deadAtRead[a]
              /\ pc' = [pc EXCEPT ![a] = AfterRecovery(a)]
    /\ UNCHANGED <<disk, truth, tgt, snap, todo, seen, deadAtRead, down, edits, kills, interrupts, clobbered, restoredLive>>

(***************************************************************************)
(* checkCanFail, canFail.ts:175-333.                                       *)
(***************************************************************************)

\* Lines 199-247: read the files the break touches and back them up.
Snapshot(r) ==
    /\ pc[r] = "snapshot"
    /\ snap' = [snap EXCEPT ![r] = [f \in tgt[r] |-> disk[f]]]
    /\ pc' = [pc EXCEPT ![r] = "clean"]
    /\ UNCHANGED <<disk, truth, lock, tgt, todo, seen, deadAtRead, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Lines 250-251: the clean pass.  The process waits here; anything else may happen meanwhile.
CleanPass(r) ==
    /\ pc[r] = "clean"
    /\ IF LockAfterBreak
         THEN /\ pc' = [pc EXCEPT ![r] = "break"]
              /\ todo' = [todo EXCEPT ![r] = tgt[r]]
         ELSE /\ pc' = [pc EXCEPT ![r] = "lock"]
              /\ UNCHANGED todo
    /\ UNCHANGED <<disk, truth, lock, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Lines 254-256 write the lock over whatever is there; lines 259-269 install the signal handlers.
WriteLock(r) ==
    /\ pc[r] = "lock"
    /\ lock' = [owner |-> r, proc |-> ProcOf(r), snaps |-> snap[r]]
    /\ IF LockAfterBreak
         THEN /\ pc' = [pc EXCEPT ![r] = "broken"]
              /\ UNCHANGED todo
         ELSE /\ pc' = [pc EXCEPT ![r] = "break"]
              /\ todo' = [todo EXCEPT ![r] = tgt[r]]
    /\ UNCHANGED <<disk, truth, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Lines 272-284: write the break, one file per step (git apply also writes file by file).
ApplyBreak(r) ==
    /\ pc[r] = "break"
    /\ \E f \in todo[r] :
         /\ disk' = [disk EXCEPT ![f] = Brk(r)]
         /\ todo' = [todo EXCEPT ![r] = @ \ {f}]
         /\ pc' = [pc EXCEPT ![r] = IF todo[r] = {f} THEN (IF LockAfterBreak THEN "lock" ELSE "broken") ELSE "break"]
    /\ UNCHANGED <<truth, lock, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Lines 285-286: the broken pass.  The process waits here with its signal handlers installed.
BrokenPass(r) ==
    /\ pc[r] = "broken"
    /\ IF UnlockBeforeRestore
         THEN /\ pc' = [pc EXCEPT ![r] = "unlock"]
              /\ UNCHANGED todo
         ELSE /\ pc' = [pc EXCEPT ![r] = "restore"]
              /\ todo' = [todo EXCEPT ![r] = tgt[r]]
    /\ UNCHANGED <<disk, truth, lock, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Line 288: restoreSnapshots in the finally block, one file per step.
Restore(r) ==
    /\ pc[r] = "restore"
    /\ \E f \in todo[r] :
         /\ RestoreWrite(f, snap[r][f], r)
         /\ todo' = [todo EXCEPT ![r] = @ \ {f}]
         /\ pc' = [pc EXCEPT ![r] = IF todo[r] = {f} THEN (IF UnlockBeforeRestore THEN "done" ELSE "unlock") ELSE "restore"]
    /\ UNCHANGED <<truth, lock, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, restoredLive>>

\* Line 291: unlinkSync deletes whatever lock is there.  If none is, it throws and the run ends with an error.
Unlock(r) ==
    /\ pc[r] = "unlock"
    /\ lock' = NoLock
    /\ IF UnlockBeforeRestore
         THEN /\ pc' = [pc EXCEPT ![r] = "restore"]
              /\ todo' = [todo EXCEPT ![r] = tgt[r]]
         ELSE /\ pc' = [pc EXCEPT ![r] = IF lock = NoLock THEN "aborted" ELSE "done"]
              /\ UNCHANGED todo
    /\ UNCHANGED <<disk, truth, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

(***************************************************************************)
(* The SIGINT and SIGTERM handler, canFail.ts:259-267.  It runs only while *)
(* the process waits on the broken pass: the code between awaits is       *)
(* synchronous, so Node runs signal handlers only at an await.  It        *)
(* restores the snapshots, deletes the lock, and exits the process, which *)
(* also ends any other tool call that process was serving.                *)
(***************************************************************************)
AtAwait(a) == pc[a] \in {"idle", "clean", "broken", "dead"} \cup Final

Interrupt(r) ==
    /\ interrupts < MaxInterrupts
    /\ pc[r] = "broken"
    /\ \A a \in Agents : ProcOf(a) = ProcOf(r) => AtAwait(a)
    /\ pc' = [a \in Agents |->
                IF a = r THEN "sigrestore"
                ELSE IF ProcOf(a) = ProcOf(r) /\ pc[a] = "idle" THEN "never"
                ELSE IF ProcOf(a) = ProcOf(r) /\ pc[a] \notin Final THEN "dead"
                ELSE pc[a]]
    /\ todo' = [todo EXCEPT ![r] = tgt[r]]
    /\ interrupts' = interrupts + 1
    /\ UNCHANGED <<disk, truth, lock, tgt, snap, seen, deadAtRead, covered, down, edits, kills, clobbered, restoredLive>>

\* Line 260: restoreSnapshots, one file per step.
SigRestore(r) ==
    /\ pc[r] = "sigrestore"
    /\ \E f \in todo[r] :
         /\ RestoreWrite(f, snap[r][f], r)
         /\ todo' = [todo EXCEPT ![r] = @ \ {f}]
    /\ UNCHANGED <<truth, lock, pc, tgt, snap, seen, deadAtRead, covered, down, edits, kills, interrupts, restoredLive>>

\* Lines 261-266: delete whatever lock is there, ignore errors, exit.
SigExit(r) ==
    /\ pc[r] = "sigrestore"
    /\ todo[r] = {}
    /\ lock' = NoLock
    /\ pc' = [pc EXCEPT ![r] = "exited"]
    /\ down' = down \cup {ProcOf(r)}
    /\ UNCHANGED <<disk, truth, tgt, snap, todo, seen, deadAtRead, covered, edits, kills, interrupts, clobbered, restoredLive>>

(***************************************************************************)
(* The environment.                                                        *)
(***************************************************************************)

\* SIGKILL: no handler runs.  Every agent in the process stops where it is.
Kill(p) ==
    /\ kills < MaxKills
    /\ p \notin down
    /\ \E a \in Agents : ProcOf(a) = p /\ Running(a)
    /\ down' = down \cup {p}
    /\ pc' = [a \in Agents |->
                IF ProcOf(a) = p /\ pc[a] = "idle" THEN "never"
                ELSE IF ProcOf(a) = p /\ pc[a] \notin Final THEN "dead"
                ELSE pc[a]]
    /\ kills' = kills + 1
    /\ UNCHANGED <<disk, truth, lock, tgt, snap, todo, seen, deadAtRead, covered, edits, interrupts, clobbered, restoredLive>>

\* The person or another agent saves a file while can-fail is busy.
Edit(f) ==
    /\ edits < MaxEdits
    /\ \E a \in Agents : Running(a)
    /\ disk' = [disk EXCEPT ![f] = EditC(edits + 1)]
    /\ truth' = [truth EXCEPT ![f] = EditC(edits + 1)]
    /\ edits' = edits + 1
    /\ UNCHANGED <<lock, pc, tgt, snap, todo, seen, deadAtRead, covered, down, kills, interrupts, clobbered, restoredLive>>

\* Every agent has finished or died.  Stuttering here keeps TLC's deadlock check for real dead ends.
Finished ==
    /\ \A a \in Agents : pc[a] \in Final \cup {"dead"}
    /\ UNCHANGED vars

Next ==
    \/ Finished
    \/ \E a \in Agents : RecoverRead(a) \/ RecoverFile(a) \/ RecoverUnlock(a)
    \/ \E r \in Runs :
         \/ Snapshot(r) \/ CleanPass(r) \/ WriteLock(r) \/ ApplyBreak(r)
         \/ BrokenPass(r) \/ Restore(r) \/ Unlock(r)
         \/ Interrupt(r) \/ SigRestore(r) \/ SigExit(r)
    \/ \E p \in Procs : Kill(p)
    \/ \E f \in Files : Edit(f)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Properties.                                                             *)
(***************************************************************************)

TypeOK ==
    /\ disk \in [Files -> Content]
    /\ truth \in [Files -> Content]
    /\ pc \in [Agents -> {"idle", "recover", "snapshot", "clean", "lock", "break", "broken",
                          "restore", "unlock", "sigrestore", "dead"} \cup Final]
    /\ covered \subseteq Agents
    /\ down \subseteq Procs

\* Nothing is running, and a recovery has finished after every run that was killed.
Quiet == \A a \in Agents : pc[a] \in Final \cup {"idle"} \/ (pc[a] = "dead" /\ a \in covered)

\* No lost content: once quiet, each file holds its original bytes or the person's latest edit,
\* never a planted break and never an older version.
NoLostContent == Quiet => disk = truth

\* One break at a time: at most one run's break is on disk.
OneBreakAtATime ==
    \A r1, r2 \in Runs :
        r1 # r2 => ~((\E f \in Files : disk[f] = Brk(r1)) /\ (\E f \in Files : disk[f] = Brk(r2)))

\* A check pass never runs against another run's break, so the verdict is about this run's break.
PassesIsolated ==
    \A r \in Runs : pc[r] \in {"clean", "broken"} =>
        \A f \in Files : disk[f].k = "break" => disk[f].r = r

\* Safe recovery: no restore overwrites content its run's break did not write.
SafeRecovery == ~clobbered

\* Recovery acts only on the lock of a run that is no longer running.
RecoverOnlyDead == ~restoredLive

=============================================================================
