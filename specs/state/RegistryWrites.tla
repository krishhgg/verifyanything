--------------------------- MODULE RegistryWrites ---------------------------
(***************************************************************************)
(* Concurrent writes to .verify/checks.json.                               *)
(*                                                                         *)
(* Code: src/core/checks.ts. upsertCheck, removeCheck, syncCheck, and      *)
(* recordFailFirst each load the file, change one check, and save it.      *)
(* checkCanFail (src/core/canFail.ts) reads the check's command, runs it   *)
(* twice, then calls recordFailFirst.                                      *)
(*                                                                         *)
(* Clients are separate processes: two agents with their own MCP servers,  *)
(* or CLI calls. Inside one Node process these functions run to the end    *)
(* without yielding, so only separate processes interleave inside a        *)
(* read-modify-write. A can-fail run awaits between reading the command    *)
(* and recording the result, so even one process interleaves there.       *)
(*                                                                         *)
(* The fixed write path: take the state lock (a create-exclusive file),   *)
(* read, write checks.json to a temp file, rename it into place, release. *)
(* A lock whose owner died is broken under a second lock, the breaker, so  *)
(* two waiters cannot both break it.                                       *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS
    Clients,
    Ids,                  \* check ids
    Cmds,                 \* commands a check can have
    MaxOps,               \* operations per client
    Crashes,              \* TRUE: a client may die at any step
    RecordChecksCommand,  \* recordFailFirst records only if the check still has the command that ran
    BugNoLock,            \* read-modify-write without the lock (main before the fix)
    BugDirectWrite,       \* write checks.json in place (main before the fix)
    BugNoBreaker          \* break a stale lock by reading its owner, then deleting it

None == "none"
\* "No check with this id." A record, like a check, so TLC can compare them.
Absent == [cmd |-> None, ff |-> None]
\* ff is the command a fail-first proof was seen with. The real record does
\* not store it; the model keeps it to check FailFirstMatchesCommand.
Check == [cmd: Cmds, ff: Cmds \cup {None}]
Empty == [i \in Ids |-> Absent]

Ops == [kind: {"upsert"}, id: Ids, cmd: Cmds] \cup [kind: {"failfirst"}, id: Ids, cmd: Cmds \cup {None}]
\* A can-fail run learns its command when it reads the check.
StartOps == [kind: {"upsert"}, id: Ids, cmd: Cmds] \cup [kind: {"failfirst"}, id: Ids, cmd: {None}]
NoOp == [kind |-> "upsert", id |-> CHOOSE i \in Ids : TRUE, cmd |-> CHOOSE x \in Cmds : TRUE]

ClientPerms == Permutations(Clients)

VARIABLES
    reg,      \* checks.json: [ok: BOOLEAN (FALSE while half written), checks: [Ids -> Check or Absent]]
    lock,     \* None, or the client whose pid is in the lock file
    breaker,  \* None, or the client holding the breaker lock
    pc,       \* [Clients -> step]
    op,       \* [Clients -> the operation under way]
    local,    \* [Clients -> the checks the client read]
    ops,      \* [Clients -> operations finished]
    want      \* ghost: checks.json if every finished write applied in the order it finished

vars == <<reg, lock, breaker, pc, op, local, ops, want>>

Steps == {"idle", "get", "lock", "breaking", "breakCheck", "unlinkStale", "read", "write", "write2", "unlock", "dead"}

TypeOK ==
    /\ reg \in [ok: BOOLEAN, checks: [Ids -> Check \cup {Absent}]]
    /\ lock \in Clients \cup {None}
    /\ breaker \in Clients \cup {None}
    /\ pc \in [Clients -> Steps]
    /\ op \in [Clients -> Ops]
    /\ want \in [Ids -> Check \cup {Absent}]

Init ==
    /\ reg = [ok |-> TRUE, checks |-> Empty]
    /\ lock = None
    /\ breaker = None
    /\ pc = [c \in Clients |-> "idle"]
    /\ op = [c \in Clients |-> NoOp]
    /\ local = [c \in Clients |-> Empty]
    /\ ops = [c \in Clients |-> 0]
    /\ want = Empty

\* What one operation does to the checks it read.
Apply(checks, o) ==
    IF o.kind = "upsert"
    \* A new command has not been seen failing, so its fail-first record is cleared.
    THEN [checks EXCEPT ![o.id] = [cmd |-> o.cmd,
                                   ff |-> IF checks[o.id] # Absent /\ checks[o.id].cmd = o.cmd
                                          THEN checks[o.id].ff ELSE None]]
    ELSE IF checks[o.id] = Absent \/ (RecordChecksCommand /\ checks[o.id].cmd # o.cmd)
    THEN checks
    ELSE [checks EXCEPT ![o.id].ff = o.cmd]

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
    /\ UNCHANGED <<reg, lock, breaker, local, ops, want>>

\* checkCanFail: getCheck reads the command without the lock, then runs it.
\* A half-written file fails to parse, and the call returns an error.
Get(c) ==
    /\ pc[c] = "get"
    /\ IF reg.ok /\ reg.checks[op[c].id] # Absent
       THEN /\ op' = [op EXCEPT ![c].cmd = reg.checks[op[c].id].cmd]
            /\ Go(c, "lock")
            /\ UNCHANGED <<local, ops>>
       ELSE Done(c)
    /\ UNCHANGED <<reg, lock, breaker, want>>

Acquire(c) ==
    /\ pc[c] = "lock"
    /\ \/ /\ BugNoLock
          /\ Go(c, "read")
          /\ UNCHANGED lock
       \/ /\ ~BugNoLock
          /\ lock = None
          /\ lock' = c
          /\ Go(c, "read")
       \/ /\ ~BugNoLock
          /\ Dead(lock)
          /\ Go(c, IF BugNoBreaker THEN "unlinkStale" ELSE "breaking")
          /\ UNCHANGED lock
    /\ UNCHANGED <<reg, breaker, op, local, ops, want>>

\* Fixed: take the breaker lock, look at the lock file again, and delete it
\* only if a dead process still owns it.
TakeBreaker(c) ==
    /\ pc[c] = "breaking"
    /\ breaker = None
    /\ breaker' = c
    /\ Go(c, "breakCheck")
    /\ UNCHANGED <<reg, lock, op, local, ops, want>>

BreakStale(c) ==
    /\ pc[c] = "breakCheck"
    /\ lock' = IF Dead(lock) THEN None ELSE lock
    /\ breaker' = None
    /\ Go(c, "lock")
    /\ UNCHANGED <<reg, op, local, ops, want>>

\* Bug: delete the lock file because its owner was dead a moment ago. Another
\* waiter may have broken it and taken a fresh lock in between.
UnlinkStale(c) ==
    /\ pc[c] = "unlinkStale"
    /\ lock' = None
    /\ Go(c, "lock")
    /\ UNCHANGED <<reg, breaker, op, local, ops, want>>

\* A waiter gives up after its timeout and returns an error.
GiveUp(c) ==
    /\ \/ pc[c] = "lock" /\ ~BugNoLock /\ lock \notin {None, c}
       \/ pc[c] = "breaking" /\ breaker # None
    /\ Done(c)
    /\ UNCHANGED <<reg, lock, breaker, want>>

Release(c) == lock' = IF lock = c THEN None ELSE lock

Read(c) ==
    /\ pc[c] = "read"
    /\ IF reg.ok
       THEN /\ local' = [local EXCEPT ![c] = reg.checks]
            /\ Go(c, "write")
            /\ UNCHANGED <<lock, op, ops>>
       ELSE /\ Release(c)
            /\ Done(c)
    /\ UNCHANGED <<reg, breaker, want>>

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
    /\ UNCHANGED <<lock, breaker, op, local, ops>>

Write2(c) ==
    /\ pc[c] = "write2"
    /\ Commit(c)
    /\ Go(c, "unlock")
    /\ UNCHANGED <<lock, breaker, op, local, ops>>

Unlock(c) ==
    /\ pc[c] = "unlock"
    /\ Release(c)
    /\ Done(c)
    /\ UNCHANGED <<reg, breaker, want>>

\* The process is killed. Its locks stay behind until someone breaks them.
Crash(c) ==
    /\ Crashes
    /\ pc[c] \notin {"idle", "dead"}
    /\ Go(c, "dead")
    /\ UNCHANGED <<reg, lock, breaker, op, local, ops, want>>

Finished == \A c \in Clients : pc[c] = "dead" \/ (pc[c] = "idle" /\ ops[c] = MaxOps)

Next ==
    \/ \E c \in Clients :
        \/ \E o \in StartOps : Start(c, o)
        \/ Get(c) \/ Acquire(c) \/ TakeBreaker(c) \/ BreakStale(c) \/ UnlinkStale(c) \/ GiveUp(c)
        \/ Read(c) \/ Write(c) \/ Write2(c) \/ Unlock(c) \/ Crash(c)
    \/ (Finished /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties *)

\* No check or fail-first record that a finished call wrote is lost: whenever
\* checks.json is readable, it equals the writes applied in the order they finished.
NoLostUpdate == reg.ok => reg.checks = want

\* A killed process never leaves checks.json unreadable.
RegistryReadable == reg.ok \/ \E c \in Clients : pc[c] = "write2"

\* A fail-first record belongs to the command the check has now.
FailFirstMatchesCommand ==
    reg.ok => \A i \in Ids : reg.checks[i] # Absent /\ reg.checks[i].ff # None => reg.checks[i].ff = reg.checks[i].cmd

=============================================================================
