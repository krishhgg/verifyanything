---------------------------- MODULE CanFailTrace ----------------------------
(***************************************************************************)
(* Trace validation: is a trace that the real code wrote a behavior of     *)
(* CanFail?                                                                *)
(*                                                                         *)
(* One agent, Traced, takes exactly the steps in Trace, in that order.     *)
(* The code writes one trace line per step (step() in src/core/canFail.ts).*)
(* Between two of those steps, every other agent and the environment       *)
(* (kills) may act as CanFail allows, and Traced may take the few steps    *)
(* the code does not log, listed in Silent.  Edits are observed: the test  *)
(* that records a trace is the only editor and writes an "edit" line at    *)
(* the moment it edits, so edits happen only where the trace has them.    *)
(* TLC searches for such a behavior.                                       *)
(*                                                                         *)
(* TraceNotFinished is violated exactly when TLC reaches the end of the    *)
(* trace, so each trace config expects that violation.  A trace the model  *)
(* cannot produce makes TLC stop with no violation, and the run fails.     *)
(***************************************************************************)
EXTENDS CanFail, Sequences

CONSTANTS
    Trace,          \* the recorded steps: [step, file, outcome, n, files] records
    Traced,         \* the agent that wrote the trace
    TracedTargets,  \* the files the traced run's break touches ({} for `va restore`)
    OtherTargets    \* the files every other run's break touches

VARIABLE i          \* how many trace steps have been matched

Event == Trace[i + 1]

TraceInit ==
    /\ Init
    /\ i = 0
    /\ Traced \in Runs => tgt[Traced] = TracedTargets
    /\ \A r \in Runs \ {Traced} : tgt[r] = OtherTargets

\* What a restore finds in file f: the break (and writes the original back), the original already, or
\* something else (and leaves it).  Same order of checks as restoreSnapshots in canFail.ts.
Outcome(f, snaps, owner) ==
    IF disk[f] = snaps[f] THEN "original"
    ELSE IF disk[f] = Brk(owner) THEN "restored"
    ELSE "kept"

\* A restore step on the event's file, with the event's outcome.
FileStep(a, e, snaps, owner) ==
    /\ e.file \in todo[a]
    /\ todo'[a] = todo[a] \ {e.file}
    /\ Outcome(e.file, snaps, owner) = e.outcome

\* The traced agent's action for one trace event.
Match(e) ==
    LET a == Traced IN
    CASE e.step = "listed"             -> List(a) /\ top'[a] = e.n
      [] e.step = "read"               -> Read(a) /\ pc'[a] = "create"
      [] e.step = "refused"            -> Read(a) /\ pc'[a] = "aborted"
      [] e.step = "created"            -> Create(a) /\ held'[a] = e.n
      [] e.step = "rechecked"          -> Verify(a) /\ pc'[a] = "recover"
      [] e.step = "backed-off"         -> Verify(a) /\ pc'[a] = "list"
      [] e.step = "recover-file"       -> RecoverFile(a) /\ FileStep(a, e, seen[a].snaps, seen[a].owner)
      [] e.step = "deleted-generation" -> (Recover(a) /\ e.n \in recq[a] /\ recq'[a] = recq[a] \ {e.n} /\ pc'[a] = "recover")
                                          \/ (RecoverDelete(a) /\ cur[a] = e.n)
      [] e.step = "drained"            -> DrainRead(a) /\ pc'[a] = "snapshot"
      [] e.step = "snapshot"           -> Snapshot(a)
      [] e.step = "clean-pass"         -> CleanPass(a)
      [] e.step = "journal"            -> Journal(a)
      [] e.step = "break-file"         -> ApplyBreak(a) /\ e.file \in todo[a] /\ todo'[a] = todo[a] \ {e.file}
      [] e.step = "break-stopped"      -> ApplyBreak(a) /\ e.file \in todo[a] /\ disk[e.file] # snap[a][e.file]
      [] e.step = "broken-pass"        -> BrokenPass(a)
      [] e.step = "restore-file"       -> Restore(a) /\ FileStep(a, e, snap[a], a)
      [] e.step = "settled"            -> RestoreDone(a)
      [] e.step = "interrupted"        -> Interrupt(a)
      [] e.step = "signal-file"        -> SigRestore(a) /\ FileStep(a, e, snap[a], a)
      [] e.step = "released"           -> Release(a) \/ SigExit(a)
      [] e.step = "edit"               -> Edit(e.file) /\ disk'[e.file] = EditC(edits + 1)
      [] OTHER                         -> FALSE

\* Steps of the traced agent that the code takes without writing a trace line: finding no more generations
\* to recover, starting to restore one, looking again after a generation vanished or another run took the
\* next one first, and listing and reading the check runs' files.
Silent(a) ==
    \/ DrainList(a)
    \/ DrainRead(a) /\ pc'[a] \in {"dread", "drain"}
    \/ Recover(a) /\ (recq[a] = {} \/ pc'[a] = "recfile")
    \/ Read(a) /\ pc'[a] = "list"
    \/ Create(a) /\ pc'[a] = "list"

\* Everything else: other agents and kills of other processes.
Others ==
    \/ \E b \in Agents \ {Traced} : AgentNext(b)
    \/ \E p \in Procs \ {ProcOf(Traced)} : Kill(p)

TraceNext ==
    \/ i < Len(Trace) /\ Match(Event) /\ i' = i + 1
    \/ (Silent(Traced) \/ Others) /\ UNCHANGED i

\* Violated once every step of the trace has been matched.
TraceNotFinished == i < Len(Trace)

=============================================================================
