--------------------------- MODULE RegistryWrites ---------------------------
(***************************************************************************)
(* Concurrent writes to .verify/checks.json.                               *)
(*                                                                         *)
(* Code: src/core/checks.ts. upsertCheck, removeCheck, syncCheck, and      *)
(* recordFailFirst each load the file, change one check, and save it.      *)
(* checkCanFail (src/core/canFail.ts) reads the check's command and        *)
(* whether it is a repro check (its reproduces text), runs it, then calls  *)
(* recordFailFirst with both.                                              *)
(*                                                                         *)
(* Clients are separate processes: two agents with their own MCP servers,  *)
(* or CLI calls. Inside one Node process these functions run to the end    *)
(* without yielding, so only separate processes interleave inside a        *)
(* read-modify-write. A can-fail run awaits between reading the command    *)
(* and recording the result, so even one process interleaves there.        *)
(*                                                                         *)
(* The fixed write path: take the state lock (a create-exclusive file),    *)
(* read, write checks.json to a temp file, rename it into place, release.  *)
(* A lock whose owner died is broken under a second lock, the breaker, so  *)
(* two waiters cannot both break it. A waiter's timeout judges the holder: *)
(* its clock starts again whenever another call takes the lock, and it     *)
(* says to delete the lock only when one holder kept it all that time.     *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS
    Clients,
    Ids,                  \* check ids
    Cmds,                 \* commands a check can have
    Reps,                 \* kinds of check: a regular check, or a repro check (reproduces set)
    MaxOps,               \* operations per client
    Crashes,              \* TRUE: a client may die at any step
    RecordChecksCommand,  \* recordFailFirst records only if the check still has the command that ran
    RecordChecksReproduces, \* ... and only if it is still the kind of check the run judged it as
    BugNoLock,            \* read-modify-write without the lock (main before the fix)
    BugDirectWrite,       \* write checks.json in place (main before the fix)
    BugNoBreaker,         \* break a stale lock by reading its owner, then deleting it
    BugWaiterClock        \* a waiter's timeout counts its own wait from the start, whoever holds the lock (main before this fix)

None == "none"
\* "No check with this id." A record, like a check, so TLC can compare them.
\* No fail-first proof. A record, like a proof, for the same reason.
NoProof == [cmd |-> None, rep |-> None]
Absent == [cmd |-> None, rep |-> None, ff |-> NoProof]
\* rep is whether the check is a repro check. A repro check's proof fails on
\* the current code and passes with a fix, the other way round from a regular
\* check's, so a proof judged as one kind is not a proof of the other.
\* ff is the command and kind a fail-first proof was seen with. The real
\* record does not store them; the model keeps them to check
\* FailFirstMatchesCommand and FailFirstMatchesKind.
Check == [cmd: Cmds, rep: Reps, ff: [cmd: Cmds, rep: Reps] \cup {NoProof}]
Empty == [i \in Ids |-> Absent]

Ops == [kind: {"upsert"}, id: Ids, cmd: Cmds, rep: Reps] \cup [kind: {"failfirst"}, id: Ids, cmd: Cmds \cup {None}, rep: Reps \cup {None}]
\* A can-fail run learns its command and kind when it reads the check.
StartOps == [kind: {"upsert"}, id: Ids, cmd: Cmds, rep: Reps] \cup [kind: {"failfirst"}, id: Ids, cmd: {None}, rep: {None}]
NoOp == [kind |-> "upsert", id |-> CHOOSE i \in Ids : TRUE, cmd |-> CHOOSE x \in Cmds : TRUE, rep |-> CHOOSE r \in Reps : TRUE]

ClientPerms == Permutations(Clients)

VARIABLES
    reg,      \* checks.json: [ok: BOOLEAN (FALSE while half written), checks: [Ids -> Check or Absent]]
    lock,     \* None, or the client whose pid is in the lock file
    breaker,  \* None, or the client holding the breaker lock
    pc,       \* [Clients -> step]
    op,       \* [Clients -> the operation under way]
    local,    \* [Clients -> the checks the client read]
    ops,      \* [Clients -> operations finished]
    want,     \* ghost: checks.json if every finished write applied in the order it finished
    epoch,    \* how many times the lock has been taken: each holder writes its own owner text
    seen,     \* [Clients -> the holder a waiter's clock started on; 0 before it looked]
    advice    \* ghost: each "held for over 10s, delete it" error, as [seen, now] holders

vars == <<reg, lock, breaker, pc, op, local, ops, want, epoch, seen, advice>>

Steps == {"idle", "get", "lock", "breaking", "breakCheck", "unlinkStale", "read", "write", "write2", "unlock", "dead"}

TypeOK ==
    /\ reg \in [ok: BOOLEAN, checks: [Ids -> Check \cup {Absent}]]
    /\ lock \in Clients \cup {None}
    /\ breaker \in Clients \cup {None}
    /\ pc \in [Clients -> Steps]
    /\ op \in [Clients -> Ops]
    /\ want \in [Ids -> Check \cup {Absent}]
    /\ epoch \in Nat
    /\ seen \in [Clients -> Nat]

Init ==
    /\ reg = [ok |-> TRUE, checks |-> Empty]
    /\ lock = None
    /\ breaker = None
    /\ pc = [c \in Clients |-> "idle"]
    /\ op = [c \in Clients |-> NoOp]
    /\ local = [c \in Clients |-> Empty]
    /\ ops = [c \in Clients |-> 0]
    /\ want = Empty
    /\ epoch = 0
    /\ seen = [c \in Clients |-> 0]
    /\ advice = {}

\* What one operation does to the checks it read.
Apply(checks, o) ==
    IF o.kind = "upsert"
    \* A new command, or a switch between a repro check and a regular one, has
    \* not been seen failing, so the fail-first record is cleared (upsertCheck).
    THEN [checks EXCEPT ![o.id] = [cmd |-> o.cmd,
                                   rep |-> o.rep,
                                   ff |-> IF checks[o.id] # Absent /\ checks[o.id].cmd = o.cmd /\ checks[o.id].rep = o.rep
                                          THEN checks[o.id].ff ELSE NoProof]]
    ELSE IF \/ checks[o.id] = Absent
            \/ RecordChecksCommand /\ checks[o.id].cmd # o.cmd
            \/ RecordChecksReproduces /\ checks[o.id].rep # o.rep
    THEN checks
    ELSE [checks EXCEPT ![o.id].ff = [cmd |-> o.cmd, rep |-> o.rep]]

Dead(c) == c \in Clients /\ pc[c] = "dead"

Go(c, step) == pc' = [pc EXCEPT ![c] = step]

\* The call returns, with or without an error. Its scratch values are dropped.
Done(c) ==
    /\ pc' = [pc EXCEPT ![c] = "idle"]
    /\ ops' = [ops EXCEPT ![c] = @ + 1]
    /\ op' = [op EXCEPT ![c] = NoOp]
    /\ local' = [local EXCEPT ![c] = Empty]

-----------------------------------------------------------------------------

Start(c, o) ==
    /\ pc[c] = "idle"
    /\ ops[c] < MaxOps
    /\ op' = [op EXCEPT ![c] = o]
    /\ Go(c, IF o.kind = "failfirst" THEN "get" ELSE "lock")
    /\ seen' = [seen EXCEPT ![c] = 0]
    /\ UNCHANGED <<reg, lock, breaker, local, ops, want, epoch, advice>>

\* checkCanFail: getCheck reads the command and reproduces without the lock,
\* then runs it.
\* A half-written file fails to parse, and the call returns an error.
Get(c) ==
    /\ pc[c] = "get"
    /\ IF reg.ok /\ reg.checks[op[c].id] # Absent
       THEN /\ op' = [op EXCEPT ![c].cmd = reg.checks[op[c].id].cmd, ![c].rep = reg.checks[op[c].id].rep]
            /\ Go(c, "lock")
            /\ UNCHANGED <<local, ops, epoch, seen, advice>>
       ELSE Done(c)
    /\ UNCHANGED <<reg, lock, breaker, want, epoch, seen, advice>>

Acquire(c) ==
    /\ pc[c] = "lock"
    /\ \/ /\ BugNoLock
          /\ Go(c, "read")
          /\ UNCHANGED <<lock, epoch>>
       \/ /\ ~BugNoLock
          /\ lock = None
          /\ lock' = c
          /\ epoch' = epoch + 1
          /\ Go(c, "read")
       \/ /\ ~BugNoLock
          /\ Dead(lock)
          /\ Go(c, IF BugNoBreaker THEN "unlinkStale" ELSE "breaking")
          /\ UNCHANGED <<lock, epoch>>
    /\ UNCHANGED <<reg, breaker, op, local, ops, want, seen, advice>>

\* Fixed: take the breaker lock, look at the lock file again, and delete it
\* only if a dead process still owns it.
TakeBreaker(c) ==
    /\ pc[c] = "breaking"
    /\ breaker = None
    /\ breaker' = c
    /\ Go(c, "breakCheck")
    /\ UNCHANGED <<reg, lock, op, local, ops, want, epoch, seen, advice>>

BreakStale(c) ==
    /\ pc[c] = "breakCheck"
    /\ lock' = IF Dead(lock) THEN None ELSE lock
    /\ breaker' = None
    /\ Go(c, "lock")
    /\ UNCHANGED <<reg, op, local, ops, want, epoch, seen, advice>>

\* Bug: delete the lock file because its owner was dead a moment ago. Another
\* waiter may have broken it and taken a fresh lock in between.
UnlinkStale(c) ==
    /\ pc[c] = "unlinkStale"
    /\ lock' = None
    /\ Go(c, "lock")
    /\ UNCHANGED <<reg, breaker, op, local, ops, want, epoch, seen, advice>>

\* A waiter reads the lock file's owner each time it fails to get in. Its clock
\* starts on the holder it sees, and starts again when another call holds it.
\* Main before this fix started the clock once, when the wait began.
Look(c) ==
    /\ pc[c] = "lock"
    /\ ~BugNoLock
    /\ lock \notin {None, c}
    /\ ~Dead(lock)
    /\ seen[c] # epoch
    /\ ~BugWaiterClock \/ seen[c] = 0
    /\ seen' = [seen EXCEPT ![c] = epoch]
    /\ UNCHANGED <<reg, lock, breaker, pc, op, local, ops, want, epoch, advice>>

\* The holder its clock started on kept the lock for the whole timeout: the
\* waiter returns "held for over 10s; if nothing is working, delete it".
GiveUpStuck(c) ==
    /\ pc[c] = "lock"
    /\ ~BugNoLock
    /\ lock \notin {None, c}
    /\ ~Dead(lock)
    /\ seen[c] # 0
    /\ BugWaiterClock \/ seen[c] = epoch
    /\ advice' = advice \cup {[seen |-> seen[c], now |-> epoch]}
    /\ Done(c)
    /\ UNCHANGED <<reg, lock, breaker, want, epoch, seen>>

\* The overall bound: behind calls that keep taking turns, a waiter gives up and
\* says the repo is busy. The model has no clock, so this can happen at any point.
GiveUp(c) ==
    /\ \/ pc[c] = "lock" /\ ~BugNoLock /\ lock \notin {None, c}
       \/ pc[c] = "breaking" /\ breaker # None
    /\ Done(c)
    /\ UNCHANGED <<reg, lock, breaker, want, epoch, seen, advice>>

Release(c) == lock' = IF lock = c THEN None ELSE lock

Read(c) ==
    /\ pc[c] = "read"
    /\ IF reg.ok
       THEN /\ local' = [local EXCEPT ![c] = reg.checks]
            /\ Go(c, "write")
            /\ UNCHANGED <<lock, op, ops, epoch, seen, advice>>
       ELSE /\ Release(c)
            /\ Done(c)
    /\ UNCHANGED <<reg, breaker, want, epoch, seen, advice>>

\* The commit point: the moment the new checks.json is in place.
Commit(c) ==
    /\ reg' = [ok |-> TRUE, checks |-> Apply(local[c], op[c])]
    /\ want' = Apply(want, op[c])

Write(c) ==
    /\ pc[c] = "write"
    /\ IF BugDirectWrite
       \* writeFileSync truncates the file first; until the write ends it is half there.
       THEN /\ reg' = [reg EXCEPT !.ok = FALSE]
            /\ Go(c, "write2")
            /\ UNCHANGED want
       \* Temp file, then rename: nothing changes until the rename.
       ELSE /\ Commit(c)
            /\ Go(c, "unlock")
    /\ UNCHANGED <<lock, breaker, op, local, ops, epoch, seen, advice>>

Write2(c) ==
    /\ pc[c] = "write2"
    /\ Commit(c)
    /\ Go(c, "unlock")
    /\ UNCHANGED <<lock, breaker, op, local, ops, epoch, seen, advice>>

Unlock(c) ==
    /\ pc[c] = "unlock"
    /\ Release(c)
    /\ Done(c)
    /\ UNCHANGED <<reg, breaker, want, epoch, seen, advice>>

\* The process is killed. Its locks stay behind until someone breaks them.
Crash(c) ==
    /\ Crashes
    /\ pc[c] \notin {"idle", "dead"}
    /\ Go(c, "dead")
    /\ UNCHANGED <<reg, lock, breaker, op, local, ops, want, epoch, seen, advice>>

Finished == \A c \in Clients : pc[c] = "dead" \/ (pc[c] = "idle" /\ ops[c] = MaxOps)

Next ==
    \/ \E c \in Clients :
        \/ \E o \in StartOps : Start(c, o)
        \/ Get(c) \/ Acquire(c) \/ TakeBreaker(c) \/ BreakStale(c) \/ UnlinkStale(c) \/ Look(c) \/ GiveUpStuck(c) \/ GiveUp(c)
        \/ Read(c) \/ Write(c) \/ Write2(c) \/ Unlock(c) \/ Crash(c)
    \/ (Finished /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties                                                              *)

\* No check or fail-first record that a finished call wrote is lost: whenever
\* checks.json is readable, it equals the writes applied in the order they finished.
NoLostUpdate == reg.ok => reg.checks = want

\* A killed process never leaves checks.json unreadable.
RegistryReadable == reg.ok \/ \E c \in Clients : pc[c] = "write2"

\* A fail-first record belongs to the command the check has now.
FailFirstMatchesCommand ==
    reg.ok => \A i \in Ids : reg.checks[i] # Absent /\ reg.checks[i].ff # NoProof => reg.checks[i].ff.cmd = reg.checks[i].cmd

\* A fail-first record belongs to the kind of check it is now: a proof judged
\* as a regular check's is never kept on a repro check, or the other way round.
FailFirstMatchesKind ==
    reg.ok => \A i \in Ids : reg.checks[i] # Absent /\ reg.checks[i].ff # NoProof => reg.checks[i].ff.rep = reg.checks[i].rep

\* The "held for over 10s, delete it" error names a holder that kept the lock
\* for the whole wait it counted: no other call took the lock in between.
StuckAdviceAccurate == \A r \in advice : r.seen = r.now

=============================================================================
