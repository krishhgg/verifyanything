------------------------------ MODULE CanFail ------------------------------
(***************************************************************************)
(* `va can-fail` as src/core/canFail.ts implements it.                     *)
(*                                                                         *)
(* A run takes the lock, restores what killed runs left broken, snapshots *)
(* the files its break touches, runs the check, records the snapshots in  *)
(* the lock, applies the break, runs the check again, puts the files      *)
(* back, and releases the lock.  `va restore` takes the lock, restores,   *)
(* and releases it.                                                        *)
(*                                                                         *)
(* The lock is a series of generation files .verify/can-fail.lock/<n>.json.*)
(* The highest one is the lock.  A run takes it by creating generation    *)
(* n+1, which fails if the file exists, and only after it has read        *)
(* generation n as released or left by a process that is gone.            *)
(*                                                                         *)
(* The break is written only over the bytes the snapshot holds, and a     *)
(* restore writes only over the bytes the break wrote.                    *)
(*                                                                         *)
(* The environment acts between any two steps: it kills a process with    *)
(* SIGKILL, interrupts one with SIGINT or SIGTERM, starts another run or  *)
(* `va restore`, or edits a file the way a person or another agent would. *)
(*                                                                         *)
(* Check runs (`va run`, `va affected --run`, `va same`, and their MCP     *)
(* tools) register a file while they run and read the lock after that.    *)
(* A run takes the lock, then waits for every live check run before it    *)
(* reads or breaks a file, so no check sees a break (ChecksIsolated).      *)
(*                                                                         *)
(* Each action names the function in canFail.ts it models and the step   *)
(* it logs there; test/spec-refs.test.ts checks that both still exist.    *)
(* File contents are tokens: the original, a run's break, or an edit.     *)
(* Two tokens are equal exactly when sha256 would say the bytes are.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Files,          \* files a break may touch
    Missing,        \* files that do not exist at the start; a break creates them
    Runs,           \* can-fail runs: `va can-fail` or check_can_fail MCP tool calls
    Restorers,      \* `va restore` or restore_interrupted_break MCP tool calls
    Checkers,       \* check runs: `va run`, `va affected --run`, `va same`, run_check, run_affected_checks, check_determinism
    SharedProcess,  \* agents that are tool calls in one MCP server process; the rest each have their own
    Server,         \* the id of that MCP server process
    Nobody,         \* a placeholder owner, file, or process
    MaxEdits,       \* edits the person or another agent makes while can-fail is busy
    MaxKills,       \* SIGKILLs the environment sends
    MaxInterrupts,  \* SIGINTs or SIGTERMs the environment sends
    EditsMatchBreak, \* an edit may write the exact bytes a run's break writes, to a file the break has not written: git switch to the ref --against puts back, or git stash
    \* Seeded bugs.  All FALSE is the code as it is.
    LockAfterCleanPass,     \* the lock is taken after the clean pass, as the code on main did
    LockCheckNotAtomic,     \* a generation is written without checking that it is new
    CreateSkipsRecheck,     \* after creating a generation, the run does not check that it is the highest
    OwnerCheckByPidOnly,    \* a lock from this process counts as abandoned, as the code on main did
    TakeoverIgnoresOwner,   \* a run takes over the lock without checking its owner
    ReleaseDeletesLock,     \* releasing deletes the generation instead of marking it done
    ReleaseBeforeRestore,   \* the lock is released before the files are restored
    JournalAfterBreak,      \* the snapshots are recorded in the lock after the break is applied
    RestoreSkipsHashCheck,  \* a restore writes the backup whatever the file holds
    BreakSkipsHashCheck,    \* the break is written whatever the file holds
    CheckThenWrite,         \* a restore checks the file and writes it in two steps, with a gap between
    CheckOnlyAtStart,       \* a check run reads the lock when it starts and registers nothing, so can-fail cannot wait for it, as the code on main did
    SameNeverChecks,        \* a check run neither registers nor reads the lock, as `va same` on main did
    RegisterAfterLockCheck, \* a check run reads the lock first and registers after, so the two sides can miss each other
    RestoreAllSnapshots     \* a run's restore goes over every snapshot, not only the files its break was written to, as the code on main did

ASSUME Missing \subseteq Files /\ SharedProcess \subseteq Runs \cup Restorers \cup Checkers
ASSUME MaxEdits \in Nat /\ MaxKills \in Nat /\ MaxInterrupts \in Nat

\* Agents that take the lock.  Check runs only read it.
LockAgents == Runs \cup Restorers
Agents == LockAgents \cup Checkers
ProcOf(a) == IF a \in SharedProcess THEN Server ELSE a
Procs == {ProcOf(a) : a \in Agents}

\* Generation numbers.  The highest one in use rises only when an agent takes the lock, so it stays at most
\* Cardinality(LockAgents).  GensBounded checks that the last one is never used, so the bound hides nothing.
Gens == 1..Cardinality(LockAgents) + 1

\* File contents.  Every token has the same fields so TLC can compare any two.
Orig == [k |-> "orig", r |-> Nobody, n |-> 0]
Absent == [k |-> "absent", r |-> Nobody, n |-> 0]
Brk(r) == [k |-> "break", r |-> r, n |-> 0]
EditC(n) == [k |-> "edit", r |-> Nobody, n |-> n]
Content == {Orig, Absent} \cup {Brk(r) : r \in Runs} \cup {EditC(n) : n \in 1..MaxEdits}
Start(f) == IF f \in Missing THEN Absent ELSE Orig

NoSnap == [f \in {} |-> Orig]
\* A lock generation: who holds it, and once the state is "breaking", the snapshots.
NoRec == [owner |-> Nobody, proc |-> Nobody, state |-> "none", snaps |-> NoSnap]

\* Steps after which an agent does nothing more.
Final == {"done", "aborted", "exited", "never"}

VARIABLES
    disk,         \* [Files -> Content]: what each file holds now
    truth,        \* ghost [Files -> Content]: the original, or the person's latest edit
    locks,        \* [Gens -> record]: the generation files, NoRec where there is none
    pc,           \* [Agents -> step]
    tgt,          \* [Runs -> SUBSET Files]: the files each run's break touches, fixed at the start
    snap,         \* [Runs -> snapshot]: each run's snapshots, held in memory and as backup files
    todo,         \* [Agents -> SUBSET Files]: files left in the loop the agent is in
    armed,        \* [Agents -> Files \cup {Nobody}]: a file a restore checked and will write next (CheckThenWrite)
    top,          \* [Agents -> 0..Len]: the highest generation the agent listed
    held,         \* [Agents -> 0..Len]: the generation the agent created, 0 for none
    recq,         \* [Agents -> SUBSET Gens]: older generations the agent still has to recover
    cur,          \* [Agents -> 0..Len]: the generation the agent is restoring from
    seen,         \* [Agents -> record]: that generation's record
    deadAtList,   \* ghost [Agents -> SUBSET Agents]: agents already dead when this agent last listed the lock
    covered,      \* ghost SUBSET Agents: dead agents that a recovery started after their death has finished for
    down,         \* SUBSET Procs: processes that were killed or have exited
    edits, kills, interrupts,
    clobbered,    \* ghost: a restore overwrote content its run's break did not write
    restoredLive, \* ghost: recovery restored the files of a run that was still running
    regs,         \* SUBSET Checkers: the check runs whose file is in .verify/can-fail.lock/checks/
    clisted,      \* [Agents -> SUBSET Gens]: lock generations a check run listed and has not read yet
    dlisted,      \* [Agents -> SUBSET Checkers]: check-run files a can-fail run listed and has not read yet
    wrote         \* [Runs -> SUBSET Files]: the files each run has written its break to (applied in breakAndRun)

chk == <<regs, clisted, dlisted>>
vars == <<disk, truth, locks, pc, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList,
          covered, down, edits, kills, interrupts, clobbered, restoredLive, chk, wrote>>

DeadNow == {a \in Agents : pc[a] = "dead"}
Running(a) == pc[a] \notin Final \cup {"idle", "dead"}
ProcAlive(p) == p \notin down
Used == {g \in Gens : locks[g] # NoRec}
Max(S) == CHOOSE m \in S : \A x \in S : x <= m
AfterRecovery(a) == IF a \in Restorers THEN "release" ELSE IF LockAfterCleanPass THEN "journal" ELSE "drain"

Init ==
    /\ disk = [f \in Files |-> Start(f)]
    /\ truth = disk
    /\ locks = [g \in Gens |-> NoRec]
    /\ pc = [a \in Agents |-> "idle"]
    /\ tgt \in [Runs -> SUBSET Files \ {{}}]
    /\ snap = [r \in Runs |-> NoSnap]
    /\ todo = [a \in Agents |-> {}]
    /\ armed = [a \in Agents |-> Nobody]
    /\ top = [a \in Agents |-> 0]
    /\ held = [a \in Agents |-> 0]
    /\ recq = [a \in Agents |-> {}]
    /\ cur = [a \in Agents |-> 0]
    /\ seen = [a \in Agents |-> NoRec]
    /\ deadAtList = [a \in Agents |-> {}]
    /\ covered = {}
    /\ down = {}
    /\ edits = 0 /\ kills = 0 /\ interrupts = 0
    /\ clobbered = FALSE
    /\ restoredLive = FALSE
    /\ regs = {}
    /\ clisted = [a \in Agents |-> {}]
    /\ dlisted = [a \in Agents |-> {}]
    /\ wrote = [r \in Runs |-> {}]

(***************************************************************************)
(* restoreSnapshots in canFail.ts, one file per step: step "restore-file", *)
(* "recover-file", or "signal-file".  A file that holds its original      *)
(* needs nothing.  A file that holds anything but this run's break was    *)
(* changed by someone else, so it is left as it is.  Otherwise write the  *)
(* backup, or delete a file that did not exist, in one rename (writeWhole).*)
(* The model treats the hash check and the rename as one step.  With      *)
(* CheckThenWrite they are two, which is what the code does: see          *)
(* CanFail.check-then-write.cfg.                                          *)
(***************************************************************************)
RestoreWrite(f, v, owner) ==
    /\ disk' = [disk EXCEPT ![f] = v]
    /\ clobbered' = (clobbered \/ disk[f] \notin {v, Brk(owner)})

RestoreStep(a, owner, snaps) ==
    \/ /\ armed[a] = Nobody
       /\ \E f \in todo[a] :
            IF RestoreSkipsHashCheck \/ disk[f] = Brk(owner)
              THEN IF CheckThenWrite /\ ~RestoreSkipsHashCheck
                     THEN /\ armed' = [armed EXCEPT ![a] = f]
                          /\ UNCHANGED <<wrote, chk, disk, todo, clobbered>>
                     ELSE /\ RestoreWrite(f, snaps[f], owner)
                          /\ todo' = [todo EXCEPT ![a] = @ \ {f}]
                          /\ UNCHANGED armed
              ELSE /\ todo' = [todo EXCEPT ![a] = @ \ {f}]
                   /\ UNCHANGED <<wrote, chk, disk, armed, clobbered>>
    \/ /\ armed[a] # Nobody
       /\ RestoreWrite(armed[a], snaps[armed[a]], owner)
       /\ todo' = [todo EXCEPT ![a] = @ \ {armed[a]}]
       /\ armed' = [armed EXCEPT ![a] = Nobody]

LoopDone(a) == todo[a] = {} /\ armed[a] = Nobody

(***************************************************************************)
(* acquireLock in canFail.ts.  checkCanFail calls it first;               *)
(* recoverInterruptedBreak (`va restore`) calls it and releases at once.  *)
(***************************************************************************)

\* ownerActive.  In this process, the run must still be in activeRuns; otherwise its process must be alive.
OwnerActive(rec, a) ==
    /\ ~TakeoverIgnoresOwner
    /\ rec.state # "done"
    /\ IF rec.proc = ProcOf(a)
         THEN ~OwnerCheckByPidOnly /\ Running(rec.owner)
         ELSE ProcAlive(rec.proc)

\* Step "listed": list the generations.
List(a) ==
    /\ \/ pc[a] = "list"
       \/ pc[a] = "idle" /\ a \in LockAgents /\ ~(LockAfterCleanPass /\ a \in Runs)
    /\ top' = [top EXCEPT ![a] = IF Used = {} THEN 0 ELSE Max(Used)]
    /\ deadAtList' = [deadAtList EXCEPT ![a] = DeadNow]
    /\ pc' = [pc EXCEPT ![a] = "read"]
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, snap, todo, armed, held, recq, cur, seen, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Step "read", or "refused": read the highest generation.  Gone: list again.  Held by an active run: refuse.
Read(a) ==
    /\ pc[a] = "read"
    /\ pc' = [pc EXCEPT ![a] =
                IF top[a] = 0 THEN "create"
                ELSE IF locks[top[a]] = NoRec THEN "list"
                ELSE IF OwnerActive(locks[top[a]], a) THEN "aborted"
                ELSE "create"]
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Step "created", through createExclusive: link a complete file to generation n+1.  If it exists, list again.
Create(a) ==
    /\ pc[a] = "create"
    /\ LET n == top[a] + 1 IN
         IF n \in Gens /\ (LockCheckNotAtomic \/ locks[n] = NoRec)
           THEN /\ locks' = [locks EXCEPT ![n] = [owner |-> a, proc |-> ProcOf(a), state |-> "running", snaps |-> NoSnap]]
                /\ held' = [held EXCEPT ![a] = n]
                /\ pc' = [pc EXCEPT ![a] = "verify"]
           ELSE /\ pc' = [pc EXCEPT ![a] = "list"]
                /\ UNCHANGED <<wrote, chk, locks, held>>
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, todo, armed, top, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Step "rechecked", or "backed-off": list again.  A newer generation means this one was created late, after a newer run
\* cleaned up: delete it and start over.  Otherwise the older generations are the ones to recover.
Verify(a) ==
    /\ pc[a] = "verify"
    /\ IF ~CreateSkipsRecheck /\ Max(Used) > held[a]
         THEN /\ locks' = [locks EXCEPT ![held[a]] = NoRec]
              /\ held' = [held EXCEPT ![a] = 0]
              /\ pc' = [pc EXCEPT ![a] = "list"]
              /\ UNCHANGED recq
         ELSE /\ recq' = [recq EXCEPT ![a] = {g \in Used : g < held[a]}]
              /\ pc' = [pc EXCEPT ![a] = "recover"]
              /\ UNCHANGED <<wrote, chk, locks, held>>
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, todo, armed, top, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* For each older generation, restore its snapshots if its break may be on disk, then delete it (step "deleted-generation").
Recover(a) ==
    /\ pc[a] = "recover"
    /\ IF recq[a] = {}
         THEN /\ pc' = [pc EXCEPT ![a] = AfterRecovery(a)]
              /\ covered' = covered \cup deadAtList[a]
              /\ UNCHANGED <<wrote, chk, locks, todo, recq, cur, seen>>
         ELSE \E g \in recq[a] :
              IF locks[g].state = "breaking"
                THEN /\ seen' = [seen EXCEPT ![a] = locks[g]]
                     /\ cur' = [cur EXCEPT ![a] = g]
                     /\ todo' = [todo EXCEPT ![a] = DOMAIN locks[g].snaps]
                     /\ pc' = [pc EXCEPT ![a] = "recfile"]
                     /\ UNCHANGED <<wrote, chk, locks, recq, covered>>
                ELSE /\ locks' = [locks EXCEPT ![g] = NoRec]
                     /\ recq' = [recq EXCEPT ![a] = @ \ {g}]
                     /\ UNCHANGED <<wrote, chk, pc, todo, cur, seen, covered>>
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, armed, top, held, deadAtList, down, edits, kills, interrupts, clobbered, restoredLive>>

\* restoreSnapshots on that generation's record (step "recover-file").
RecoverFile(a) ==
    /\ pc[a] = "recfile"
    /\ RestoreStep(a, seen[a].owner, seen[a].snaps)
    /\ restoredLive' = (restoredLive \/ Running(seen[a].owner))
    /\ UNCHANGED <<wrote, chk, truth, locks, pc, tgt, snap, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts>>

\* Delete the generation once its files are restored (step "deleted-generation").
RecoverDelete(a) ==
    /\ pc[a] = "recfile"
    /\ LoopDone(a)
    /\ locks' = [locks EXCEPT ![cur[a]] = NoRec]
    /\ recq' = [recq EXCEPT ![a] = @ \ {cur[a]}]
    /\ pc' = [pc EXCEPT ![a] = "recover"]
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, todo, armed, top, held, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

(***************************************************************************)
(* waitForCheckRuns in canFail.ts.  checkCanFail calls it right after it  *)
(* takes the lock, before breakAndRun reads a file.  It lists the files   *)
(* in .verify/can-fail.lock/checks/ and reads each one.  A live check run *)
(* makes it sleep and list again; a file whose process is gone is         *)
(* deleted.  Once a check run outlives its own timeouts, it gives up and  *)
(* releases the lock.                                                      *)
(***************************************************************************)

\* checkRunOwner: in this process, the check run must still be running; otherwise its process must be alive.
CheckLive(c, a) == IF ProcOf(c) = ProcOf(a) THEN Running(c) ELSE ProcAlive(ProcOf(c))

DrainList(r) ==
    /\ pc[r] = "drain"
    /\ dlisted' = [dlisted EXCEPT ![r] = regs]
    /\ pc' = [pc EXCEPT ![r] = "dread"]
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, regs, clisted>>

DrainRead(r) ==
    /\ pc[r] = "dread"
    /\ IF dlisted[r] = {}
         THEN /\ pc' = [pc EXCEPT ![r] = "snapshot"]
              /\ UNCHANGED <<wrote, regs, dlisted>>
         ELSE \E c \in dlisted[r] :
              IF c \notin regs
                THEN /\ dlisted' = [dlisted EXCEPT ![r] = @ \ {c}]
                     /\ UNCHANGED <<wrote, pc, regs>>
              ELSE IF CheckLive(c, r)
                THEN /\ \/ pc' = [pc EXCEPT ![r] = "drain"]      \* wait, then list again
                        \/ pc' = [pc EXCEPT ![r] = "release"]    \* it outlived its timeouts: give up
                     /\ dlisted' = [dlisted EXCEPT ![r] = {}]
                     /\ UNCHANGED regs
              ELSE /\ regs' = regs \ {c}
                   /\ dlisted' = [dlisted EXCEPT ![r] = @ \ {c}]
                   /\ UNCHANGED pc
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, clisted>>

(***************************************************************************)
(* guardCheckRun in canFail.ts, which runAndRecord (`va run`, run_check), *)
(* runChecksTogether (`va affected --run`, run_affected_checks), and      *)
(* checkDeterminism (`va same`, check_determinism) run their commands in. *)
(* A check run writes its file, then lists and reads the lock generations *)
(* (assertNoBreakOnDisk).  It refuses if a can-fail run or `va restore`   *)
(* is active, or a killed run left its break on disk.  Otherwise it runs  *)
(* its command, records the result, and deletes its file.                 *)
(***************************************************************************)
Guarded == ~SameNeverChecks
Registers == Guarded /\ ~CheckOnlyAtStart

CStart(c) ==
    /\ pc[c] = "idle"
    /\ regs' = IF Registers /\ ~RegisterAfterLockCheck THEN regs \cup {c} ELSE regs
    /\ pc' = [pc EXCEPT ![c] = IF Guarded THEN "clist" ELSE "checking"]
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, clisted, dlisted>>

CList(c) ==
    /\ pc[c] = "clist"
    /\ clisted' = [clisted EXCEPT ![c] = Used]
    /\ pc' = [pc EXCEPT ![c] = "cread"]
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, regs, dlisted>>

\* A killed run's break is still in one of its files: holdingBreak in assertNoBreakOnDisk.
LeftBreak(rec) == rec.state = "breaking" /\ \E f \in DOMAIN rec.snaps : disk[f] = Brk(rec.owner)

CRead(c) ==
    /\ pc[c] = "cread"
    /\ IF clisted[c] = {}
         THEN /\ pc' = [pc EXCEPT ![c] = "checking"]
              /\ regs' = IF Registers /\ RegisterAfterLockCheck THEN regs \cup {c} ELSE regs
              /\ UNCHANGED clisted
         ELSE \E g \in clisted[c] :
              IF locks[g] # NoRec /\ locks[g].state # "done" /\ (OwnerActive(locks[g], c) \/ LeftBreak(locks[g]))
                THEN /\ pc' = [pc EXCEPT ![c] = "cdone"]        \* refuse
                     /\ clisted' = [clisted EXCEPT ![c] = {}]
                     /\ UNCHANGED regs
                ELSE /\ clisted' = [clisted EXCEPT ![c] = @ \ {g}]
                     /\ UNCHANGED <<wrote, pc, regs>>
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, dlisted>>

\* The command runs and reads the files the whole time; ChecksIsolated holds in every state of it.  Then
\* the result is recorded.
CRun(c) ==
    /\ pc[c] = "checking"
    /\ pc' = [pc EXCEPT ![c] = "cdone"]
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, chk>>

\* The finally block deletes the file.
CEnd(c) ==
    /\ pc[c] = "cdone"
    /\ regs' = regs \ {c}
    /\ pc' = [pc EXCEPT ![c] = "done"]
    /\ UNCHANGED <<wrote, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive, clisted, dlisted>>

(***************************************************************************)
(* breakAndRun in canFail.ts.                                             *)
(***************************************************************************)

\* Step "snapshot": read each file the break touches once, work out the break from it, and back it up.
Snapshot(r) ==
    /\ \/ pc[r] = "snapshot"
       \/ pc[r] = "idle" /\ LockAfterCleanPass
    /\ snap' = [snap EXCEPT ![r] = [f \in tgt[r] |-> disk[f]]]
    /\ pc' = [pc EXCEPT ![r] = "clean"]
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Step "clean-pass": the clean pass.  The process waits here; anything else may happen meanwhile.
CleanPass(r) ==
    /\ pc[r] = "clean"
    /\ pc' = [pc EXCEPT ![r] = IF LockAfterCleanPass THEN "list" ELSE IF JournalAfterBreak THEN "break" ELSE "journal"]
    /\ todo' = [todo EXCEPT ![r] = IF JournalAfterBreak THEN tgt[r] ELSE @]
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, snap, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Step "journal": record the snapshots in the lock (writeGeneration, a rename over the generation file).  Then the
\* signal handler is installed.
Journal(r) ==
    /\ pc[r] = "journal"
    /\ locks' = [locks EXCEPT ![held[r]] = [owner |-> r, proc |-> ProcOf(r), state |-> "breaking", snaps |-> snap[r]]]
    /\ pc' = [pc EXCEPT ![r] = IF JournalAfterBreak THEN "broken" ELSE "break"]
    /\ todo' = [todo EXCEPT ![r] = IF JournalAfterBreak THEN @ ELSE tgt[r]]
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* The files the restore in breakAndRun goes over: those the break was written to.
Restorable(r) == IF RestoreAllSnapshots THEN tgt[r] ELSE wrote[r]

\* Step "break-file": write the break one file per step, each only over the bytes the snapshot holds.
\* Step "break-stopped": a file someone changed during the clean pass stops the break; the finally block restores.
ApplyBreak(r) ==
    /\ pc[r] = "break"
    /\ \E f \in todo[r] :
         IF BreakSkipsHashCheck \/ disk[f] = snap[r][f]
           THEN /\ disk' = [disk EXCEPT ![f] = Brk(r)]
                /\ wrote' = [wrote EXCEPT ![r] = @ \cup {f}]
                /\ todo' = [todo EXCEPT ![r] = @ \ {f}]
                /\ pc' = [pc EXCEPT ![r] = IF todo[r] = {f} THEN (IF JournalAfterBreak THEN "journal" ELSE "broken") ELSE "break"]
           ELSE /\ pc' = [pc EXCEPT ![r] = IF JournalAfterBreak THEN "journal" ELSE "restore"]
                /\ todo' = [todo EXCEPT ![r] = IF JournalAfterBreak THEN {} ELSE Restorable(r)]
                /\ UNCHANGED <<disk, wrote>>
    /\ UNCHANGED <<chk, truth, locks, tgt, snap, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* Step "broken-pass": the broken pass.  The process waits here with its signal handlers installed.
BrokenPass(r) ==
    /\ pc[r] = "broken"
    /\ pc' = [pc EXCEPT ![r] = IF ReleaseBeforeRestore THEN "release" ELSE "restore"]
    /\ todo' = [todo EXCEPT ![r] = Restorable(r)]
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, snap, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* restoreSnapshots in the finally block (step "restore-file").
Restore(r) ==
    /\ pc[r] = "restore"
    /\ RestoreStep(r, r, snap[r])
    /\ UNCHANGED <<wrote, chk, truth, locks, pc, tgt, snap, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, restoredLive>>

\* Step "settled": once restoreSnapshots returns, the finally block rewrites the generation (writeGeneration).  It
\* keeps only the files the restore could not settle, and with none left it says "running" with no snapshots.  The
\* run still holds the lock while it runs the unbroken side once more and writes its evidence, and a kill there
\* leaves no break in the lock.  It keeps each file the break was written to that no longer holds its snapshot.
RestoreDone(r) ==
    /\ pc[r] = "restore"
    /\ LoopDone(r)
    /\ LET left == {f \in wrote[r] : disk[f] # snap[r][f]} IN
         locks' = IF ReleaseBeforeRestore THEN locks
                  ELSE [locks EXCEPT ![held[r]] =
                          IF left = {} THEN [@ EXCEPT !.state = "running", !.snaps = NoSnap]
                          ELSE [@ EXCEPT !.snaps = [f \in left |-> snap[r][f]]]]
    /\ pc' = [pc EXCEPT ![r] = IF ReleaseBeforeRestore THEN "done" ELSE "release"]
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

\* releaseLock (step "released"), from checkCanFail's finally block or from recoverInterruptedBreak for
\* `va restore`: mark the generation done.
Release(a) ==
    /\ pc[a] = "release"
    /\ locks' = [locks EXCEPT ![held[a]] = IF ReleaseDeletesLock THEN NoRec ELSE [@ EXCEPT !.state = "done"]]
    /\ pc' = [pc EXCEPT ![a] = IF ReleaseBeforeRestore /\ a \in Runs THEN "restore" ELSE "done"]
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, clobbered, restoredLive>>

(***************************************************************************)
(* The SIGINT, SIGTERM, and SIGHUP handler, onStopSignal (step           *)
(* "interrupted").  It runs only while the process waits on the broken    *)
(* pass: the code between awaits is synchronous, so Node runs signal      *)
(* handlers only at an await.  It restores the snapshots, releases the    *)
(* lock, and exits the process, which also ends any other tool call that  *)
(* process was serving.                                                    *)
(***************************************************************************)
AtAwait(a) == pc[a] \in {"idle", "drain", "clean", "broken", "checking", "dead"} \cup Final

Interrupt(r) ==
    /\ interrupts < MaxInterrupts
    /\ pc[r] = "broken"
    /\ \A a \in Agents : ProcOf(a) = ProcOf(r) => AtAwait(a)
    /\ pc' = [a \in Agents |->
                IF a = r THEN "sigrestore"
                ELSE IF ProcOf(a) = ProcOf(r) /\ pc[a] = "idle" THEN "never"
                ELSE IF ProcOf(a) = ProcOf(r) /\ pc[a] \notin Final THEN "dead"
                ELSE pc[a]]
    /\ todo' = [todo EXCEPT ![r] = Restorable(r)]
    /\ interrupts' = interrupts + 1
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, snap, armed, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, clobbered, restoredLive>>

\* restoreSnapshots (step "signal-file").
SigRestore(r) ==
    /\ pc[r] = "sigrestore"
    /\ RestoreStep(r, r, snap[r])
    /\ UNCHANGED <<wrote, chk, truth, locks, pc, tgt, snap, top, held, recq, cur, seen, deadAtList, covered, down, edits, kills, interrupts, restoredLive>>

\* releaseLock (step "released"), then exit.
SigExit(r) ==
    /\ pc[r] = "sigrestore"
    /\ LoopDone(r)
    /\ locks' = [locks EXCEPT ![held[r]] = IF ReleaseDeletesLock THEN NoRec ELSE [@ EXCEPT !.state = "done"]]
    /\ pc' = [pc EXCEPT ![r] = "exited"]
    /\ down' = down \cup {ProcOf(r)}
    /\ UNCHANGED <<wrote, chk, disk, truth, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, edits, kills, interrupts, clobbered, restoredLive>>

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
    /\ UNCHANGED <<wrote, chk, disk, truth, locks, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, edits, interrupts, clobbered, restoredLive>>

\* The person or another agent saves a file, or puts back its original, while can-fail is busy.  With
\* EditsMatchBreak the edit can also be the exact bytes a run's break writes, to a file that run has not written:
\* git switch to the ref --against puts back, or git stash.  An edit to the break's bytes on a file the break
\* did write cannot be told from the break by any hash, so the model leaves it out.
MatchingBreak(f) == IF EditsMatchBreak THEN {Brk(r) : r \in {x \in Runs : f \in tgt[x] \ wrote[x]}} ELSE {}

Edit(f) ==
    /\ edits < MaxEdits
    /\ \E a \in Agents : Running(a)
    /\ \E v \in {EditC(edits + 1), Start(f)} \cup MatchingBreak(f) :
         /\ disk' = [disk EXCEPT ![f] = v]
         /\ truth' = [truth EXCEPT ![f] = v]
    /\ edits' = edits + 1
    /\ UNCHANGED <<wrote, chk, locks, pc, tgt, snap, todo, armed, top, held, recq, cur, seen, deadAtList, covered, down, kills, interrupts, clobbered, restoredLive>>

\* Every agent has finished or died.  Stuttering here keeps TLC's deadlock check for real dead ends.
Finished ==
    /\ \A a \in Agents : pc[a] \in Final \cup {"dead"}
    /\ UNCHANGED vars

\* Everything one agent does, including the signal handler its process runs for it.
AgentNext(a) ==
    \/ /\ a \in LockAgents
       /\ \/ List(a) \/ Read(a) \/ Create(a) \/ Verify(a) \/ Recover(a) \/ RecoverFile(a) \/ RecoverDelete(a)
          \/ Release(a)
    \/ /\ a \in Runs
       /\ \/ DrainList(a) \/ DrainRead(a)
          \/ Snapshot(a) \/ CleanPass(a) \/ Journal(a) \/ ApplyBreak(a)
          \/ BrokenPass(a) \/ Restore(a) \/ RestoreDone(a)
          \/ Interrupt(a) \/ SigRestore(a) \/ SigExit(a)
    \/ /\ a \in Checkers
       /\ CStart(a) \/ CList(a) \/ CRead(a) \/ CRun(a) \/ CEnd(a)

Next ==
    \/ Finished
    \/ \E a \in Agents : AgentNext(a)
    \/ \E p \in Procs : Kill(p)
    \/ \E f \in Files : Edit(f)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Properties.                                                             *)
(***************************************************************************)

TypeOK ==
    /\ disk \in [Files -> Content]
    /\ truth \in [Files -> Content]
    /\ \A g \in Gens : locks[g] = NoRec \/ locks[g].state \in {"running", "breaking", "done"}
    /\ pc \in [Agents -> {"idle", "list", "read", "create", "verify", "recover", "recfile", "drain", "dread", "snapshot", "clean",
                          "journal", "break", "broken", "restore", "release", "sigrestore", "clist", "cread", "checking", "cdone", "dead"} \cup Final]
    /\ regs \subseteq Checkers
    /\ wrote \in [Runs -> SUBSET Files]
    /\ armed \in [Agents -> Files \cup {Nobody}]
    /\ held \in [Agents -> {0} \cup Gens]
    /\ covered \subseteq Agents
    /\ down \subseteq Procs

\* The generation numbers in Gens are enough: the last one is never used.
GensBounded == locks[Cardinality(LockAgents) + 1] = NoRec

\* Nothing is running, and a recovery has finished after every run that was killed.
Quiet == \A a \in Agents : pc[a] \in Final \cup {"idle"} \/ (pc[a] = "dead" /\ a \in covered)

\* No lost content: once quiet, each file holds its original bytes or the person's latest edit,
\* never a planted break and never an older version.
NoLostContent == Quiet => disk = truth

\* A break is on disk in f: a run's break bytes that are not the person's own version.  Someone can write a
\* break's bytes themselves (EditsMatchBreak); then they are that person's file, not a break.
BreakOn(f) == disk[f].k = "break" /\ disk[f] # truth[f]

\* One break at a time: at most one run's break is on disk.
OneBreakAtATime ==
    \A r1, r2 \in Runs :
        r1 # r2 => ~((\E f \in Files : BreakOn(f) /\ disk[f] = Brk(r1)) /\ (\E f \in Files : BreakOn(f) /\ disk[f] = Brk(r2)))

\* A check pass never runs against another run's break, so the verdict is about this run's break.
PassesIsolated ==
    \A r \in Runs : pc[r] \in {"clean", "broken"} =>
        \A f \in Files : BreakOn(f) => disk[f].r = r

\* A check run's command never runs while a can-fail break is on disk, so the result it records is about
\* the code, not a break.
ChecksIsolated == \A c \in Checkers : pc[c] = "checking" => \A f \in Files : ~BreakOn(f)

\* Safe recovery: no restore overwrites content its run's break did not write.
SafeRecovery == ~clobbered

\* Recovery acts only on the lock of a run that is no longer running.
RecoverOnlyDead == ~restoredLive

\* At most one running agent holds the lock.  An agent holds it once its recheck finds no newer generation.
Holds(a) == Running(a) /\ held[a] # 0 /\ pc[a] # "verify"
OneHolder == \A a, b \in Agents : a # b => ~(Holds(a) /\ Holds(b))

=============================================================================
