---------------------------- MODULE RunEvidence ----------------------------
(***************************************************************************)
(* Concurrent evidence writes under .verify/runs/.                          *)
(*                                                                         *)
(* Code: src/core/evidence.ts.                                             *)
(*   currentRun   reads runs/CURRENT; if it names no run, startRun makes   *)
(*                one and points CURRENT at it.                            *)
(*   startRun     `va new-run` and `va report --close`: a fresh run, on    *)
(*                purpose.                                                 *)
(*   addEntry     numbers an entry as the count of entry files plus one.   *)
(*   recordArtifact  names the copy <count of artifact files + 1>-<label>. *)
(*                                                                         *)
(* Clients are separate processes (two agents, or CLI calls). Inside one  *)
(* Node process these functions run to the end without yielding.          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Clients,
    Labels,                \* artifact labels
    MaxOps,                \* calls per client
    BugRacyCurrent,        \* create a run without the lock and write CURRENT in place (main before the fix)
    BugArtifactOverwrite   \* copy an artifact over a file of the same name (main before the fix)

None == "none"
NoRun == 0   \* runs are numbered from 1
ClientPerms == Permutations(Clients)

VARIABLES
    current,     \* runs/CURRENT: a run number, or NoRun when the file is missing or half written
    runs,        \* run folders with a run.json
    nextRun,     \* number of the next run folder (stands in for the random run id)
    entries,     \* entry files: [run, client, k, seq, at]
    files,       \* artifact files: [run, num, label, owner], owner = <<client, k>> whose bytes it holds
    artEntries,  \* artifact entries: [run, num, label, client, k]
    closed,      \* runs that startRun replaced on purpose
    lock,        \* None, or the client holding the state lock
    pc, kind, label, run, cnt, num, at, ops, clock

vars == <<current, runs, nextRun, entries, files, artEntries, closed, lock, pc, kind, label, run, cnt, num, at, ops, clock>>
local == <<pc, kind, label, run, cnt, num, at>>

Init ==
    /\ current = NoRun
    /\ runs = {}
    /\ nextRun = 1
    /\ entries = {}
    /\ files = {}
    /\ artEntries = {}
    /\ closed = {}
    /\ lock = None
    /\ pc = [c \in Clients |-> "idle"]
    /\ kind = [c \in Clients |-> "note"]
    /\ label = [c \in Clients |-> CHOOSE l \in Labels : TRUE]
    /\ run = [c \in Clients |-> 0]
    /\ cnt = [c \in Clients |-> 0]
    /\ num = [c \in Clients |-> 0]
    /\ at = [c \in Clients |-> 0]
    /\ ops = [c \in Clients |-> 0]
    /\ clock = 0

Go(c, step) == pc' = [pc EXCEPT ![c] = step]
Valid(r) == r \in runs

\* The call returns. Its scratch values are dropped.
Done(c) ==
    /\ pc' = [pc EXCEPT ![c] = "idle"]
    /\ ops' = [ops EXCEPT ![c] = @ + 1]
    /\ run' = [run EXCEPT ![c] = 0]
    /\ cnt' = [cnt EXCEPT ![c] = 0]
    /\ num' = [num EXCEPT ![c] = 0]
    /\ at' = [at EXCEPT ![c] = 0]

\* What the call does once it knows its run.
AfterRun(c) == IF kind[c] = "artifact" THEN "acount" ELSE "count"

-----------------------------------------------------------------------------

Start(c, k, l) ==
    /\ pc[c] = "idle"
    /\ ops[c] < MaxOps
    /\ k = "artifact" \/ l = CHOOSE x \in Labels : TRUE   \* only artifacts have a label
    /\ kind' = [kind EXCEPT ![c] = k]
    /\ label' = [label EXCEPT ![c] = l]
    /\ Go(c, IF k = "newrun" THEN (IF BugRacyCurrent THEN "nmk" ELSE "nlock") ELSE "cr")
    /\ UNCHANGED <<current, runs, nextRun, entries, files, artEntries, closed, lock, run, cnt, num, at, ops, clock>>

\* currentRun: read CURRENT. A missing or half-written pointer names no run.
ReadCurrent(c) ==
    /\ pc[c] = "cr"
    /\ IF Valid(current)
       THEN /\ run' = [run EXCEPT ![c] = current]
            /\ Go(c, AfterRun(c))
       ELSE /\ Go(c, IF BugRacyCurrent THEN "mk" ELSE "crLock")
            /\ UNCHANGED run
    /\ UNCHANGED <<current, runs, nextRun, entries, files, artEntries, closed, lock, kind, label, cnt, num, at, ops, clock>>

\* Main before the fix: startRun makes a folder, then writes CURRENT in place.
MakeRun(c) ==
    /\ pc[c] \in {"mk", "nmk"}
    /\ runs' = runs \cup {nextRun}
    /\ run' = [run EXCEPT ![c] = nextRun]
    /\ nextRun' = nextRun + 1
    /\ Go(c, IF pc[c] = "mk" THEN "cw1" ELSE "nw1")
    /\ UNCHANGED <<current, entries, files, artEntries, closed, lock, kind, label, cnt, num, at, ops, clock>>

\* writeFileSync truncates CURRENT, then writes the id.
TruncateCurrent(c) ==
    /\ pc[c] \in {"cw1", "nw1"}
    /\ closed' = IF pc[c] = "nw1" /\ Valid(current) THEN closed \cup {current} ELSE closed
    /\ current' = NoRun
    /\ Go(c, IF pc[c] = "cw1" THEN "cw2" ELSE "nw2")
    /\ UNCHANGED <<runs, nextRun, entries, files, artEntries, lock, kind, label, run, cnt, num, at, ops, clock>>

WriteCurrent(c) ==
    /\ pc[c] \in {"cw2", "nw2"}
    /\ current' = run[c]
    /\ IF pc[c] = "cw2"
       THEN /\ Go(c, AfterRun(c))
            /\ UNCHANGED <<ops, run, cnt, num, at>>
       ELSE Done(c)
    /\ UNCHANGED <<runs, nextRun, entries, files, artEntries, closed, lock, kind, label, clock>>

\* Fixed: run creation and new-run take the state lock. CURRENT is written to a
\* temp file and renamed, so a reader sees the old id or the new one.
Lock(c) ==
    /\ pc[c] \in {"crLock", "nlock"}
    /\ lock = None
    /\ lock' = c
    /\ Go(c, IF pc[c] = "crLock" THEN "crMake" ELSE "nMake")
    /\ UNCHANGED <<current, runs, nextRun, entries, files, artEntries, closed, kind, label, run, cnt, num, at, ops, clock>>

\* currentRun, holding the lock: read CURRENT again, and make a run only if
\* it still names none.
CreateIfMissing(c) ==
    /\ pc[c] = "crMake"
    /\ lock' = None
    /\ IF Valid(current)
       THEN /\ run' = [run EXCEPT ![c] = current]
            /\ UNCHANGED <<current, runs, nextRun>>
       ELSE /\ runs' = runs \cup {nextRun}
            /\ current' = nextRun
            /\ run' = [run EXCEPT ![c] = nextRun]
            /\ nextRun' = nextRun + 1
    /\ Go(c, AfterRun(c))
    /\ UNCHANGED <<entries, files, artEntries, closed, kind, label, cnt, num, at, ops, clock>>

\* startRun, holding the lock: the old run is closed on purpose.
NewRun(c) ==
    /\ pc[c] = "nMake"
    /\ lock' = None
    /\ runs' = runs \cup {nextRun}
    /\ closed' = IF Valid(current) THEN closed \cup {current} ELSE closed
    /\ current' = nextRun
    /\ nextRun' = nextRun + 1
    /\ Done(c)
    /\ UNCHANGED <<entries, files, artEntries, kind, label, clock>>

\* addEntry: count the entry files, then write <count + 1>-<time>-<id>.json
\* with the wx flag. The time is when the entry was made.
CountEntries(c) ==
    /\ pc[c] = "count"
    /\ cnt' = [cnt EXCEPT ![c] = Cardinality({e \in entries : e.run = run[c]})]
    /\ at' = [at EXCEPT ![c] = clock]
    /\ clock' = clock + 1
    /\ Go(c, "add")
    /\ UNCHANGED <<current, runs, nextRun, entries, files, artEntries, closed, lock, kind, label, run, num, ops>>

AddEntry(c) ==
    /\ pc[c] = "add"
    /\ entries' = entries \cup {[run |-> run[c], client |-> c, k |-> ops[c], seq |-> cnt[c] + 1, at |-> at[c]]}
    /\ artEntries' = IF kind[c] = "artifact"
                     THEN artEntries \cup {[run |-> run[c], num |-> num[c], label |-> label[c], client |-> c, k |-> ops[c]]}
                     ELSE artEntries
    /\ Done(c)
    /\ UNCHANGED <<current, runs, nextRun, files, closed, lock, kind, label, clock>>

\* recordArtifact: count the artifact files, then copy to <count + 1>-<label>.
CountArtifacts(c) ==
    /\ pc[c] = "acount"
    /\ num' = [num EXCEPT ![c] = Cardinality({f \in files : f.run = run[c]}) + 1]
    /\ Go(c, "acopy")
    /\ UNCHANGED <<current, runs, nextRun, entries, files, artEntries, closed, lock, kind, label, run, cnt, at, ops, clock>>

SameName(f, c) == f.run = run[c] /\ f.num = num[c] /\ f.label = label[c]

CopyArtifact(c) ==
    /\ pc[c] = "acopy"
    /\ IF (\E f \in files : SameName(f, c)) /\ ~BugArtifactOverwrite
       \* Fixed: the copy refuses to replace a file (COPYFILE_EXCL), so try the next number.
       THEN /\ num' = [num EXCEPT ![c] = @ + 1]
            /\ UNCHANGED <<files, pc>>
       ELSE /\ files' = {f \in files : ~SameName(f, c)}
                        \cup {[run |-> run[c], num |-> num[c], label |-> label[c], owner |-> <<c, ops[c]>>]}
            /\ Go(c, "count")
            /\ UNCHANGED num
    /\ UNCHANGED <<current, runs, nextRun, entries, artEntries, closed, lock, kind, label, run, cnt, at, ops, clock>>

Finished == \A c \in Clients : pc[c] = "idle" /\ ops[c] = MaxOps

Next ==
    \/ \E c \in Clients :
        \/ \E k \in {"note", "artifact", "newrun"}, l \in Labels : Start(c, k, l)
        \/ ReadCurrent(c) \/ MakeRun(c) \/ TruncateCurrent(c) \/ WriteCurrent(c)
        \/ Lock(c) \/ CreateIfMissing(c) \/ NewRun(c)
        \/ CountEntries(c) \/ AddEntry(c) \/ CountArtifacts(c) \/ CopyArtifact(c)
    \/ (Finished /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties *)

\* Every entry is in the run CURRENT names, or in a run someone closed on
\* purpose. An entry in a run that CURRENT stopped naming by accident never
\* reaches a report.
NoLostEntry == \A e \in entries : e.run = current \/ e.run \in closed

\* readEntries sorts by file name: sequence number, then time. One client's
\* entries in a run come back in the order the client recorded them.
EntryOrder ==
    \A e1, e2 \in entries :
        (e1.client = e2.client /\ e1.run = e2.run /\ e1.k < e2.k)
            => (e1.seq < e2.seq \/ (e1.seq = e2.seq /\ e1.at < e2.at))

\* No two artifact entries name the same file.
UniqueArtifactNames ==
    \A a1, a2 \in artEntries :
        a1 # a2 => <<a1.run, a1.num, a1.label>> # <<a2.run, a2.num, a2.label>>

\* Every artifact entry's file still holds the bytes that call copied.
ArtifactsKept ==
    \A a \in artEntries : \E f \in files :
        f.run = a.run /\ f.num = a.num /\ f.label = a.label /\ f.owner = <<a.client, a.k>>

=============================================================================
