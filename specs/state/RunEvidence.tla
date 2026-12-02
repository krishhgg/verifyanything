---------------------------- MODULE RunEvidence ----------------------------
(***************************************************************************)
(* Concurrent evidence writes under .verify/runs/.                          *)
(*                                                                         *)
(* Code: src/core/evidence.ts, src/core/checks.ts, src/core/report.ts.      *)
(*   currentRun   reads runs/CURRENT; if it names no run, startRun makes   *)
(*                one and points CURRENT at it.                            *)
(*   startRun     `va new-run`: a fresh run, on purpose.                   *)
(*   addEntry     numbers an entry as the count of entry files plus one.   *)
(*   recordArtifact  names the copy <count of artifact files + 1>-<label>. *)
(*   addEntryToCurrentRun  a check result (va run, run_check, can-fail,    *)
(*                va same), after the command ran, and every note and      *)
(*                artifact: take the state lock, read CURRENT, write the   *)
(*                entry, release.                                          *)
(*   buildReport with close  `va report --close`: take the state lock,     *)
(*                read CURRENT, add the gaps it was given as notes, read   *)
(*                the entries, write the report, start the next run,       *)
(*                release. Right after a close the run it started is      *)
(*                empty: then the report, and its gaps, are of the run    *)
(*                that close closed, and no run is started.               *)
(*                                                                         *)
(* Clients are separate processes (two agents, or CLI calls). Inside one  *)
(* Node process these functions run to the end without yielding, except   *)
(* that a check awaits its command between reading CURRENT and writing.   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Clients,
    Labels,                \* artifact labels
    Kinds,                 \* the calls clients make: "note", "artifact", "newrun", "check", "close"
    MaxOps,                \* calls per client
    BugRacyCurrent,        \* create a run without the lock and write CURRENT in place (main before #44)
    BugArtifactOverwrite,  \* copy an artifact over a file of the same name (main before #44)
    BugResultToStartRun,   \* a check result goes to the run read when the check started, without the lock (main before #76)
    BugCloseUnlocked,      \* report --close reads the entries, then starts the next run under a separate lock (main before #76)
    BugNoteUnlocked,       \* notes and artifacts read CURRENT and write without the lock (main before the note lock)
    BugTimeOnlyNames,      \* entry files are named by time and a random id, with no sequence number (seeded)
    BugCloseEmpty          \* a close right after a close reports and closes the new, empty run (main before this fix)

None == "none"
NoRun == 0   \* runs are numbered from 1
ClientPerms == Permutations(Clients)

VARIABLES
    current,     \* runs/CURRENT: a run number, or NoRun when the file is missing or half written
    runs,        \* run folders with a run.json
    nextRun,     \* number of the next run folder (stands in for the random run id)
    entries,     \* entry files: [run, client, k, seq, at, kind]
    files,       \* artifact files: [run, num, label, owner], owner = <<client, k>> whose bytes it holds
    artEntries,  \* artifact entries: [run, num, label, client, k]
    closed,      \* runs that startRun replaced on purpose
    reports,     \* the latest report report --close wrote of each run: run -> the entries it listed
    afterOf,     \* pairs <<r, p>>: the close that closed run p started run r
    lock,        \* None, or the client holding the state lock
    pc, kind, label, run, cnt, num, at, ops, clock

vars == <<current, runs, nextRun, entries, files, artEntries, closed, reports, afterOf, lock, pc, kind, label, run, cnt, num, at, ops, clock>>
shared == <<current, runs, nextRun, entries, files, artEntries, closed, reports, afterOf>>

Init ==
    /\ current = NoRun
    /\ runs = {}
    /\ nextRun = 1
    /\ entries = {}
    /\ files = {}
    /\ artEntries = {}
    /\ closed = {}
    /\ reports = [r \in {} |-> {}]
    /\ afterOf = {}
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

\* What the call does once currentRun, without the lock, gives it a run.
\* A check then runs its command; report --close (with BugCloseUnlocked) reads the entries.
AfterRun(c) ==
    CASE kind[c] = "artifact" -> "acount"
      [] kind[c] = "check"    -> "exec"
      [] kind[c] = "close"    -> "report"
      [] OTHER                -> "count"

\* What the call does once it holds the lock and has read CURRENT.
AfterLockedRun(c) ==
    CASE kind[c] = "close"    -> "report"
      [] kind[c] = "artifact" -> "acount"
      [] OTHER                -> "count"

-----------------------------------------------------------------------------

Start(c, k, l) ==
    /\ pc[c] = "idle"
    /\ ops[c] < MaxOps
    /\ k = "artifact" \/ l = CHOOSE x \in Labels : TRUE   \* only artifacts have a label
    /\ kind' = [kind EXCEPT ![c] = k]
    /\ label' = [label EXCEPT ![c] = l]
    /\ Go(c, CASE k = "newrun" -> (IF BugRacyCurrent THEN "nmk" ELSE "nlock")
               [] k = "close"  -> (IF BugCloseUnlocked THEN "cr" ELSE "clLock")
               [] k \in {"note", "artifact"} /\ ~BugNoteUnlocked -> "rlock"
               [] OTHER        -> "cr")
    /\ UNCHANGED <<shared, lock, run, cnt, num, at, ops, clock>>

\* currentRun: read CURRENT. A missing or half-written pointer names no run.
\* A check reads it here when it starts (runAndRecord's startedIn, can-fail's run).
ReadCurrent(c) ==
    /\ pc[c] = "cr"
    /\ IF Valid(current)
       THEN /\ run' = [run EXCEPT ![c] = current]
            /\ Go(c, AfterRun(c))
       ELSE /\ Go(c, IF BugRacyCurrent THEN "mk" ELSE "crLock")
            /\ UNCHANGED run
    /\ UNCHANGED <<shared, lock, kind, label, cnt, num, at, ops, clock>>

\* Main before #44: startRun makes a folder, then writes CURRENT in place.
MakeRun(c) ==
    /\ pc[c] \in {"mk", "nmk"}
    /\ runs' = runs \cup {nextRun}
    /\ run' = [run EXCEPT ![c] = nextRun]
    /\ nextRun' = nextRun + 1
    /\ Go(c, IF pc[c] = "mk" THEN "cw1" ELSE "nw1")
    /\ UNCHANGED <<current, entries, files, artEntries, closed, reports, afterOf, lock, kind, label, cnt, num, at, ops, clock>>

\* writeFileSync truncates CURRENT, then writes the id.
TruncateCurrent(c) ==
    /\ pc[c] \in {"cw1", "nw1"}
    /\ closed' = IF pc[c] = "nw1" /\ Valid(current) THEN closed \cup {current} ELSE closed
    /\ current' = NoRun
    /\ Go(c, IF pc[c] = "cw1" THEN "cw2" ELSE "nw2")
    /\ UNCHANGED <<runs, nextRun, entries, files, artEntries, reports, afterOf, lock, kind, label, run, cnt, num, at, ops, clock>>

WriteCurrent(c) ==
    /\ pc[c] \in {"cw2", "nw2"}
    /\ current' = run[c]
    /\ IF pc[c] = "cw2"
       THEN /\ Go(c, AfterRun(c))
            /\ UNCHANGED <<ops, run, cnt, num, at>>
       ELSE Done(c)
    /\ UNCHANGED <<runs, nextRun, entries, files, artEntries, closed, reports, afterOf, lock, kind, label, clock>>

\* withStateLock: create .verify/runs/state.lock exclusively.
\*   crLock   currentRun found no run.
\*   nlock    startRun (va new-run, or report --close with BugCloseUnlocked).
\*   clLock   report --close: held from reading CURRENT to starting the next run.
\*   rlock    addEntryToCurrentRun: a note or artifact, or a check once its
\*            command has finished.
Lock(c) ==
    /\ pc[c] \in {"crLock", "nlock", "clLock", "rlock"}
    /\ lock = None
    /\ lock' = c
    /\ Go(c, CASE pc[c] = "crLock" -> "crMake"
               [] pc[c] = "nlock"  -> "nMake"
               [] OTHER            -> "lkRead")
    /\ UNCHANGED <<shared, kind, label, run, cnt, num, at, ops, clock>>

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
    /\ UNCHANGED <<entries, files, artEntries, closed, reports, afterOf, kind, label, cnt, num, at, ops, clock>>

\* currentRun called inside withStateLock (addEntryToCurrentRun, report --close).
\* The lock is shared within the process, so a missing run is made here.
LockedRead(c) ==
    /\ pc[c] = "lkRead"
    /\ IF Valid(current)
       THEN /\ run' = [run EXCEPT ![c] = current]
            /\ UNCHANGED <<current, runs, nextRun>>
       ELSE /\ runs' = runs \cup {nextRun}
            /\ current' = nextRun
            /\ run' = [run EXCEPT ![c] = nextRun]
            /\ nextRun' = nextRun + 1
    /\ Go(c, AfterLockedRun(c))
    /\ UNCHANGED <<entries, files, artEntries, closed, reports, afterOf, lock, kind, label, cnt, num, at, ops, clock>>

\* startRun, holding the lock: the old run is closed on purpose.
NewRun(c) ==
    /\ pc[c] = "nMake"
    /\ lock' = None
    /\ runs' = runs \cup {nextRun}
    /\ closed' = IF Valid(current) THEN closed \cup {current} ELSE closed
    /\ afterOf' = IF kind[c] = "close" /\ Valid(current) THEN afterOf \cup {<<nextRun, current>>} ELSE afterOf
    /\ current' = nextRun
    /\ nextRun' = nextRun + 1
    /\ Done(c)
    /\ UNCHANGED <<entries, files, artEntries, reports, kind, label, clock>>

\* A check's command runs. Other calls go on meanwhile. Then the result is
\* written to the run current now, under the lock (addEntryToCurrentRun), or,
\* before #76, to the run read when the check started.
Exec(c) ==
    /\ pc[c] = "exec"
    /\ Go(c, IF BugResultToStartRun THEN "count" ELSE "rlock")
    /\ UNCHANGED <<shared, lock, kind, label, run, cnt, num, at, ops, clock>>

\* The runs whose close started run r.
ClosedBefore(r) == {p[2] : p \in {q \in afterOf : q[1] = r}}

\* Right after a close, the run it started has no entries: the report is of the run before it.
Redirect(c) ==
    /\ ~BugCloseEmpty /\ ~BugCloseUnlocked
    /\ ~\E e \in entries : e.run = run[c]
    /\ ClosedBefore(run[c]) # {}

\* The run a close reports.
Reported(c) == IF Redirect(c) THEN CHOOSE p \in ClosedBefore(run[c]) : TRUE ELSE run[c]

\* The gap a close is given, added as a note to the run it reports (writeReport's note).
Gap(c, r) == [run |-> r, client |-> c, k |-> ops[c], seq |-> Cardinality({e \in entries : e.run = r}) + 1, at |-> clock, kind |-> "gap"]

\* report --close: add the gap, readEntries, renderReport, write REPORT.md. Then startRun:
\* inside the same lock, or (before #76) after taking it again. A report of the run
\* before an empty one starts no run: that run is closed already.
\* Before #76 the model leaves the gap out, so that config shows only the lock.
WriteReport(c) ==
    /\ pc[c] = "report"
    /\ LET r == Reported(c)
           now == IF BugCloseUnlocked THEN entries ELSE entries \cup {Gap(c, r)}
       IN /\ entries' = now
          /\ reports' = (r :> {e \in now : e.run = r}) @@ reports
    /\ IF Redirect(c)
       THEN /\ lock' = None
            /\ Done(c)
       ELSE /\ Go(c, IF BugCloseUnlocked THEN "nlock" ELSE "nMake")
            /\ UNCHANGED <<lock, run, cnt, num, at, ops>>
    /\ UNCHANGED <<current, runs, nextRun, files, artEntries, closed, afterOf, kind, label, clock>>

\* addEntry: count the entry files, then write <count + 1>-<time>-<id>.json
\* with the wx flag. The time is when the entry was made, in milliseconds, so
\* two entries can share it: the clock may or may not move on.
CountEntries(c) ==
    /\ pc[c] = "count"
    /\ cnt' = [cnt EXCEPT ![c] = Cardinality({e \in entries : e.run = run[c]})]
    /\ at' = [at EXCEPT ![c] = clock]
    /\ clock' \in {clock, clock + 1}
    /\ Go(c, "add")
    /\ UNCHANGED <<shared, lock, kind, label, run, num, ops>>

\* The write ends addEntryToCurrentRun, which releases the lock.
AddEntry(c) ==
    /\ pc[c] = "add"
    /\ entries' = entries \cup {[run |-> run[c], client |-> c, k |-> ops[c], seq |-> IF BugTimeOnlyNames THEN 0 ELSE cnt[c] + 1, at |-> at[c], kind |-> kind[c]]}
    /\ artEntries' = IF kind[c] = "artifact"
                     THEN artEntries \cup {[run |-> run[c], num |-> num[c], label |-> label[c], client |-> c, k |-> ops[c]]}
                     ELSE artEntries
    /\ lock' = IF lock = c THEN None ELSE lock
    /\ Done(c)
    /\ UNCHANGED <<current, runs, nextRun, files, closed, reports, afterOf, kind, label, clock>>

\* recordArtifact: count the artifact files, then move the copy to
\* <count + 1>-<label>. Since the note lock this happens under the state lock;
\* the bytes are copied to a temp file before it, which the model leaves out.
CountArtifacts(c) ==
    /\ pc[c] = "acount"
    /\ num' = [num EXCEPT ![c] = Cardinality({f \in files : f.run = run[c]}) + 1]
    /\ Go(c, "acopy")
    /\ UNCHANGED <<shared, lock, kind, label, run, cnt, at, ops, clock>>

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
    /\ UNCHANGED <<current, runs, nextRun, entries, artEntries, closed, reports, afterOf, lock, kind, label, run, cnt, at, ops, clock>>

Finished == \A c \in Clients : pc[c] = "idle" /\ ops[c] = MaxOps

Next ==
    \/ \E c \in Clients :
        \/ \E k \in Kinds, l \in Labels : Start(c, k, l)
        \/ ReadCurrent(c) \/ MakeRun(c) \/ TruncateCurrent(c) \/ WriteCurrent(c)
        \/ Lock(c) \/ CreateIfMissing(c) \/ LockedRead(c) \/ NewRun(c)
        \/ Exec(c) \/ WriteReport(c)
        \/ CountEntries(c) \/ AddEntry(c) \/ CountArtifacts(c) \/ CopyArtifact(c)
    \/ (Finished /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties *)

\* Every entry is in the run CURRENT names, or in a run someone closed on
\* purpose. An entry in a run that CURRENT stopped naming by accident never
\* reaches a report.
NoLostEntry == \A e \in entries : e.run = current \/ e.run \in closed

\* readEntries sorts by file name: sequence number, then time, then a random
\* id. One client's entries in a run come back in the order the client
\* recorded them. Two entries with the same sequence number and time could
\* come back either way, so they break it.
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

\* A closed run's latest report lists every check result in that run. No
\* result lands in a run after report --close wrote its report.
ReportHasEveryResult ==
    \A r \in DOMAIN reports : \A e \in entries :
        (e.run = r /\ e.kind = "check") => e \in reports[r]

\* The same for every entry, notes and artifacts included.
ReportHasEveryEntry ==
    \A r \in DOMAIN reports : \A e \in entries : e.run = r => e \in reports[r]

\* A run a close started is never reported holding nothing but the gaps a close
\* added: a second close reports the results the first one closed, and
\* publishing, which follows the same rule, pushes them.
FollowUpReportsEvidence ==
    \A r \in DOMAIN reports : ClosedBefore(r) # {} => \E e \in reports[r] : e.kind # "gap"

=============================================================================
