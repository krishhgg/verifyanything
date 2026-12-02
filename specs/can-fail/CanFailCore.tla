----------------------------- MODULE CanFailCore -----------------------------
(***************************************************************************)
(* The core of can-fail's safety argument, for any number of files, runs,  *)
(* and versions of a file.  CanFailCoreProof.tla proves it with TLAPS.     *)
(*                                                                         *)
(* This is CanFail.tla with the lock as one atomic step: a run takes it    *)
(* only when no live run holds it, and then restores every journal a dead  *)
(* run left before it reads any file.  CanFail.tla checks with TLC, within *)
(* its bounds, that the generation lock in canFail.ts behaves that way     *)
(* (OneHolder, RecoverOnlyDead).  Everything else is as in CanFail.tla:    *)
(* hash-checked writes, the journal written before the break, kills at     *)
(* any step, and edits by someone else at any step.                        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Files,    \* any set of files
    Runs,     \* any set of runs
    Values,   \* any set of file versions a person can write
    NoRun

ASSUME NoRunNotARun == NoRun \notin Runs

\* A file holds a version someone wrote, or a run's break.
Person(v) == [k |-> "person", v |-> v]
Brk(r) == [k |-> "break", v |-> r]
PersonContent == {Person(v) : v \in Values}
Content == PersonContent \cup {Brk(r) : r \in Runs}

Phases == {"idle", "recover", "snapshot", "clean", "journal", "break", "broken", "restore", "settled", "done", "dead"}

VARIABLES
    disk,     \* what each file holds
    truth,    \* ghost: the version the person expects, the original or their latest edit
    holder,   \* the run that holds the lock, or NoRun
    live,     \* runs whose process has not been killed
    pc,       \* each run's step
    tgt,      \* the files each run's break touches
    snap,     \* each run's snapshot
    todo,     \* files left in the loop a run is in
    jrnl,     \* each run's journal in the lock: "none", "breaking", or "done"
    jtodo     \* files of a dead run's journal that recovery has not restored yet

vars == <<disk, truth, holder, live, pc, tgt, snap, todo, jrnl, jtodo>>

TypeOK ==
    /\ disk \in [Files -> Content]
    /\ truth \in [Files -> PersonContent]
    /\ holder \in Runs \cup {NoRun}
    /\ live \subseteq Runs
    /\ pc \in [Runs -> Phases]
    /\ tgt \in [Runs -> SUBSET Files]
    /\ snap \in [Runs -> [Files -> Content]]
    /\ todo \in [Runs -> SUBSET Files]
    /\ jrnl \in [Runs -> {"none", "breaking", "done"}]
    /\ jtodo \in [Runs -> SUBSET Files]

Init ==
    /\ disk \in [Files -> PersonContent]
    /\ truth = disk
    /\ holder = NoRun
    /\ live = Runs
    /\ pc = [r \in Runs |-> "idle"]
    /\ tgt \in [Runs -> SUBSET Files]
    /\ snap = [r \in Runs |-> disk]
    /\ todo = [r \in Runs |-> {}]
    /\ jrnl = [r \in Runs |-> "none"]
    /\ jtodo = [r \in Runs |-> {}]

\* acquireLock: take the lock when no live run holds it.
Acquire(r) ==
    /\ pc[r] = "idle" /\ r \in live
    /\ holder = NoRun \/ holder \notin live
    /\ holder' = r
    /\ pc' = [pc EXCEPT ![r] = "recover"]
    /\ UNCHANGED <<disk, truth, live, tgt, snap, todo, jrnl, jtodo>>

\* acquireLock: restore one file of a dead run's journal, only if it still holds that run's break.
RecoverFile(r, x, f) ==
    /\ pc[r] = "recover" /\ holder = r
    /\ x \notin live /\ jrnl[x] = "breaking" /\ f \in jtodo[x]
    /\ disk' = IF disk[f] = Brk(x) THEN [disk EXCEPT ![f] = snap[x][f]] ELSE disk
    /\ jtodo' = [jtodo EXCEPT ![x] = @ \ {f}]
    /\ UNCHANGED <<truth, holder, live, pc, tgt, snap, todo, jrnl>>

\* acquireLock: a dead run's journal with every file restored is done.
RecoverDone(r, x) ==
    /\ pc[r] = "recover" /\ holder = r
    /\ x \notin live /\ jrnl[x] = "breaking" /\ jtodo[x] = {}
    /\ jrnl' = [jrnl EXCEPT ![x] = "done"]
    /\ UNCHANGED <<disk, truth, holder, live, pc, tgt, snap, todo, jtodo>>

\* Once no journal records a break, the run starts.
Start(r) ==
    /\ pc[r] = "recover"
    /\ \A x \in Runs : jrnl[x] # "breaking"
    /\ pc' = [pc EXCEPT ![r] = "snapshot"]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, snap, todo, jrnl, jtodo>>

Snapshot(r) ==
    /\ pc[r] = "snapshot"
    /\ snap' = [snap EXCEPT ![r] = disk]
    /\ pc' = [pc EXCEPT ![r] = "clean"]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, todo, jrnl, jtodo>>

CleanPass(r) ==
    /\ pc[r] = "clean"
    /\ pc' = [pc EXCEPT ![r] = "journal"]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, snap, todo, jrnl, jtodo>>

\* The lock records the snapshots before any file changes.
Journal(r) ==
    /\ pc[r] = "journal"
    /\ jrnl' = [jrnl EXCEPT ![r] = "breaking"]
    /\ jtodo' = [jtodo EXCEPT ![r] = tgt[r]]
    /\ todo' = [todo EXCEPT ![r] = tgt[r]]
    /\ pc' = [pc EXCEPT ![r] = "break"]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, snap>>

\* Write the break over a file only if it holds the snapshot's bytes; otherwise stop and restore.
Break(r, f) ==
    /\ pc[r] = "break" /\ f \in todo[r]
    /\ IF disk[f] = snap[r][f]
         THEN /\ disk' = [disk EXCEPT ![f] = Brk(r)]
              /\ todo' = [todo EXCEPT ![r] = @ \ {f}]
              /\ UNCHANGED pc
         ELSE /\ pc' = [pc EXCEPT ![r] = "restore"]
              /\ todo' = [todo EXCEPT ![r] = tgt[r]]
              /\ UNCHANGED disk
    /\ UNCHANGED <<truth, holder, live, tgt, snap, jrnl, jtodo>>

BreakDone(r) ==
    /\ pc[r] = "break" /\ todo[r] = {}
    /\ pc' = [pc EXCEPT ![r] = "broken"]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, snap, todo, jrnl, jtodo>>

BrokenPass(r) ==
    /\ pc[r] = "broken"
    /\ pc' = [pc EXCEPT ![r] = "restore"]
    /\ todo' = [todo EXCEPT ![r] = tgt[r]]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, snap, jrnl, jtodo>>

\* Restore a file only if it still holds this run's break.
Restore(r, f) ==
    /\ pc[r] = "restore" /\ f \in todo[r]
    /\ disk' = IF disk[f] = Brk(r) THEN [disk EXCEPT ![f] = snap[r][f]] ELSE disk
    /\ todo' = [todo EXCEPT ![r] = @ \ {f}]
    /\ UNCHANGED <<truth, holder, live, pc, tgt, snap, jrnl, jtodo>>

\* Once every file is restored, the lock stops recording the break (step "settled"), though the run holds
\* the lock while it runs the unbroken side once more and writes its evidence.
Settle(r) ==
    /\ pc[r] = "restore" /\ todo[r] = {}
    /\ jrnl' = [jrnl EXCEPT ![r] = "done"]
    /\ pc' = [pc EXCEPT ![r] = "settled"]
    /\ UNCHANGED <<disk, truth, holder, live, tgt, snap, todo, jtodo>>
Release(r) ==
    /\ pc[r] = "settled"
    /\ holder' = NoRun
    /\ pc' = [pc EXCEPT ![r] = "done"]
    /\ UNCHANGED <<disk, truth, live, tgt, snap, todo, jrnl, jtodo>>

\* SIGKILL at any step.
Kill(r) ==
    /\ r \in live
    /\ live' = live \ {r}
    /\ pc' = [pc EXCEPT ![r] = "dead"]
    /\ UNCHANGED <<disk, truth, holder, tgt, snap, todo, jrnl, jtodo>>

\* Someone writes a version of a file at any time.
Edit(f, v) ==
    /\ disk' = [disk EXCEPT ![f] = Person(v)]
    /\ truth' = [truth EXCEPT ![f] = Person(v)]
    /\ UNCHANGED <<holder, live, pc, tgt, snap, todo, jrnl, jtodo>>

Next ==
    \/ \E r \in Runs :
         \/ Acquire(r) \/ Start(r) \/ Snapshot(r) \/ CleanPass(r) \/ Journal(r)
         \/ BreakDone(r) \/ BrokenPass(r) \/ Settle(r) \/ Release(r) \/ Kill(r)
         \/ \E f \in Files : Break(r, f) \/ Restore(r, f)
         \/ \E x \in Runs : RecoverDone(r, x) \/ \E f \in Files : RecoverFile(r, x, f)
    \/ \E f \in Files, v \in Values : Edit(f, v)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* What is proved.                                                         *)
(***************************************************************************)

\* Once no journal records a break, every file holds the person's version: the original or their latest edit.
NoLostContent == (\A x \in Runs : jrnl[x] # "breaking") => disk = truth

\* A file that differs from the person's version holds a run's break, and that run's journal can restore it.
Recoverable ==
    \A f \in Files : disk[f] # truth[f] =>
        \E x \in Runs : disk[f] = Brk(x) /\ jrnl[x] = "breaking" /\ snap[x][f] = truth[f]

\* Every restore, in a run or in recovery, writes the person's version.
SafeRestore ==
    [][\A r, x \in Runs, f \in Files :
         (Restore(r, f) \/ RecoverFile(r, x, f)) /\ disk'[f] # disk[f] => disk'[f] = truth[f]]_vars

(***************************************************************************)
(* The inductive invariant.                                                *)
(***************************************************************************)

Busy == {"recover", "snapshot", "clean", "journal", "break", "broken", "restore", "settled"}

\* A live run that is busy holds the lock.
IHolder == \A r \in live : pc[r] \in Busy => r = holder

\* Only the holder's journal or a dead run's journal can record a break.
IJournal ==
    \A x \in Runs : jrnl[x] = "breaking" =>
        \/ x \notin live /\ jtodo[x] \subseteq tgt[x]
        \/ x = holder /\ pc[x] \in {"break", "broken", "restore"} /\ jtodo[x] = tgt[x]

\* The runs that are not live are exactly the dead ones.
IDead == \A x \in Runs : x \notin live <=> pc[x] = "dead"

\* Once the holder is past recovery, no other run's journal records a break.
IPast ==
    holder \in live /\ pc[holder] \in Busy \ {"recover"} =>
        \A x \in Runs : x # holder => jrnl[x] # "breaking"

\* Every break on disk: its run's journal records it, can restore it, and has the person's version.
IBreak ==
    \A f \in Files, x \in Runs : disk[f] = Brk(x) =>
        /\ jrnl[x] = "breaking"
        /\ f \in tgt[x]
        /\ snap[x][f] = truth[f]
        /\ x \notin live => f \in jtodo[x]
        /\ x \in live => /\ pc[x] \in {"break", "broken", "restore"}
                         /\ pc[x] = "break" => f \notin todo[x]
                         /\ pc[x] = "restore" => f \in todo[x]

\* Anything else on disk is the person's version.
IPerson == \A f \in Files : disk[f] \in PersonContent => disk[f] = truth[f]

\* A live run between its journal and its release has its journal record a break.
IPhase == \A r \in live : pc[r] \in {"break", "broken", "restore"} => jrnl[r] = "breaking"

ITodo == \A r \in Runs : todo[r] \subseteq tgt[r]

Inv == TypeOK /\ IHolder /\ IJournal /\ IDead /\ IPast /\ IBreak /\ IPerson /\ IPhase /\ ITodo

=============================================================================
