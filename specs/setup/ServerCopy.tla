---------------------------- MODULE ServerCopy ----------------------------
(***************************************************************************)
(* The copy of Verify Anything that setup keeps in a per-user folder, and  *)
(* the agent configs that start it.                                        *)
(*                                                                         *)
(* Code: src/setup/copy.ts (installCopy, removeCopy) and                   *)
(* src/setup/clients.ts (planSetup with copyAction and copyRemovals,       *)
(* planUninstall, applyActions).                                           *)
(*                                                                         *)
(* Setup installs the copy of version v, points each agent it was asked    *)
(* to set up at it, then deletes the older copies no config starts.        *)
(* Uninstall takes setup's entries out, then deletes the copies no config  *)
(* starts. A server the person added by hand (`hand`) may start a copy     *)
(* too. Any step may fail on its own, as when setup cannot read a config,  *)
(* and the run may die at any step: the copy is built in a work folder and *)
(* renamed into place, so a kill leaves that work folder, never part of a  *)
(* copy.                                                                   *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    MaxRuns,
    BugRegisterFirst, \* write the entries, then install the copy they start
    BugNoGate,        \* write an entry even after the copy failed to install
    BugPruneByPlan,   \* delete the copies the plan picked without reading the configs again
    BugIgnoreHand,    \* count only setup's own entries when deciding nothing starts a copy
    BugNoPrune        \* never delete a copy

Versions == {"v1", "v2"}
Clients == {"c1", "c2"}
None == "none"

VARIABLES
    copies,  \* versions whose copy is in place, whole, with its marker
    work,    \* a work folder a killed run left
    entry,   \* [Clients -> Versions \cup {None}]: the copy each agent's entry starts
    hand,    \* the copy a server the person added by hand starts, or None
    run,     \* the current run: kind, version, clients, planned removals, hand at plan time
    pc,      \* where the run is
    todo,    \* clients the run still has to register or remove
    ok,      \* every step of the run so far did what the plan said
    runs

vars == <<copies, work, entry, hand, run, pc, todo, ok, runs>>

\* The copies some config starts: setup's entries and, unless the bug is on, the person's own.
Named(e, h) == ({e[c] : c \in Clients} \cup (IF BugIgnoreHand THEN {} ELSE {h})) \ {None}
\* The copies a config really starts, whatever setup looks at.
Started(e, h) == ({e[c] : c \in Clients} \cup {h}) \ {None}

NoRun == [kind |-> "none", v |-> "v1", clients |-> {}, planned |-> {}, handAtPlan |-> None]

TypeOK ==
    /\ copies \subseteq Versions
    /\ work \in BOOLEAN
    /\ entry \in [Clients -> Versions \cup {None}]
    /\ hand \in Versions \cup {None}
    /\ pc \in {"idle", "plan", "install", "rename", "register", "remove", "prune"}
    /\ todo \subseteq Clients
    /\ ok \in BOOLEAN
    /\ runs \in 0..MaxRuns

Init ==
    /\ copies = {}
    /\ work = FALSE
    /\ entry = [c \in Clients |-> None]
    /\ hand = None
    /\ run = NoRun
    /\ pc = "idle"
    /\ todo = {}
    /\ ok = TRUE
    /\ runs = 0

\* The entries once a run is done, as its plan expects them.
After(kind, v, S) == [c \in Clients |-> IF c \in S THEN (IF kind = "setup" THEN v ELSE None) ELSE entry[c]]

\* planSetup and planUninstall: read the configs and pick the copies no config would start after the run.
Plan(kind, v, S) ==
    /\ pc = "idle" /\ runs < MaxRuns
    /\ run' = [kind |-> kind, v |-> v, clients |-> S, handAtPlan |-> hand,
               planned |-> IF BugNoPrune THEN {}
                           ELSE {u \in copies : u \notin Named(After(kind, v, S), hand) /\ (kind = "uninstall" \/ u # v)}]
    /\ pc' = "plan"
    /\ UNCHANGED <<copies, work, entry, hand, todo, ok, runs>>

\* The person approves the plan.
Approve ==
    /\ pc = "plan"
    /\ pc' = IF run.kind = "uninstall" THEN "remove" ELSE IF BugRegisterFirst THEN "register" ELSE "install"
    /\ todo' = run.clients
    /\ ok' = TRUE
    /\ UNCHANGED <<copies, work, entry, hand, run, runs>>

\* installCopy: copy every file into a work folder, then rename it into place. A copy already there is current.
InstallCopy ==
    /\ pc = "install"
    /\ IF run.v \in copies
         THEN /\ pc' = IF BugRegisterFirst THEN "prune" ELSE "register"
              /\ UNCHANGED work
         ELSE /\ pc' = "rename"
              /\ work' = TRUE
    /\ UNCHANGED <<copies, entry, hand, run, todo, ok, runs>>

Rename ==
    /\ pc = "rename"
    /\ copies' = copies \cup {run.v}
    /\ work' = FALSE
    /\ pc' = IF BugRegisterFirst THEN "prune" ELSE "register"
    /\ UNCHANGED <<entry, hand, run, todo, ok, runs>>

\* The install fails, as on a full disk: installCopy deletes its work folder, and the run goes on.
InstallFails ==
    /\ pc \in {"install", "rename"}
    /\ run.v \notin copies
    /\ work' = FALSE
    /\ ok' = FALSE
    /\ pc' = IF BugRegisterFirst THEN "prune" ELSE "register"
    /\ UNCHANGED <<copies, entry, hand, run, todo, runs>>

\* register-mcp for one client. applyActions refuses it while the copy is not in place.
Register(c) ==
    /\ pc = "register" /\ c \in todo
    /\ IF BugNoGate \/ BugRegisterFirst \/ run.v \in copies
         THEN /\ entry' = [entry EXCEPT ![c] = run.v]
              /\ UNCHANGED ok
         ELSE /\ ok' = FALSE
              /\ UNCHANGED entry
    /\ todo' = todo \ {c}
    /\ UNCHANGED <<copies, work, hand, run, pc, runs>>

\* remove-mcp for one client.
Remove(c) ==
    /\ pc = "remove" /\ c \in todo
    /\ entry' = [entry EXCEPT ![c] = None]
    /\ todo' = todo \ {c}
    /\ UNCHANGED <<copies, work, hand, run, pc, ok, runs>>

\* Setup cannot read or edit this client's config now, so its entry stays as it was.
StepFails(c) ==
    /\ pc \in {"register", "remove"} /\ c \in todo
    /\ todo' = todo \ {c}
    /\ ok' = FALSE
    /\ UNCHANGED <<copies, work, entry, hand, run, pc, runs>>

StepsDone ==
    /\ pc \in {"register", "remove"} /\ todo = {}
    /\ pc' = IF pc = "register" /\ BugRegisterFirst THEN "install" ELSE "prune"
    /\ UNCHANGED <<copies, work, entry, hand, run, todo, ok, runs>>

\* remove-copy for one planned copy: deleted when no config starts it now, kept otherwise.
Prune(u) ==
    /\ pc = "prune" /\ u \in run.planned /\ u \in copies
    /\ copies' = IF BugPruneByPlan \/ u \notin Named(entry, hand) THEN copies \ {u} ELSE copies
    /\ run' = [run EXCEPT !.planned = @ \ {u}]
    /\ UNCHANGED <<work, entry, hand, pc, todo, ok, runs>>

\* The run ends. The work folders killed runs left were in its plan, or the install cleared them.
Finish ==
    /\ pc = "prune" /\ run.planned \cap copies = {}
    /\ work' = FALSE
    /\ pc' = "idle"
    /\ run' = NoRun
    /\ runs' = runs + 1
    /\ UNCHANGED <<copies, entry, hand, todo, ok>>

\* The process dies, or the person cancels at the prompt. A kill mid-copy leaves the work folder.
Crash ==
    /\ pc # "idle"
    /\ work' = (work \/ pc = "rename")
    /\ pc' = "idle"
    /\ run' = NoRun
    /\ todo' = {}
    /\ runs' = runs + 1
    /\ UNCHANGED <<copies, entry, hand, ok>>

\* The person edits a config while no run is active, or while a run waits at the prompt.
PersonEdits ==
    /\ pc \in {"idle", "plan"}
    /\ \/ \E u \in copies : hand' = u /\ UNCHANGED entry
       \/ hand' = None /\ UNCHANGED entry
       \/ \E c \in Clients : entry' = [entry EXCEPT ![c] = None] /\ UNCHANGED hand
    /\ UNCHANGED <<copies, work, run, pc, todo, ok, runs>>

Next ==
    \/ \E k \in {"setup", "uninstall"}, v \in Versions, S \in SUBSET Clients : S # {} /\ Plan(k, v, S)
    \/ Approve \/ InstallCopy \/ Rename \/ InstallFails \/ StepsDone \/ Finish \/ Crash \/ PersonEdits
    \/ \E c \in Clients : Register(c) \/ Remove(c) \/ StepFails(c)
    \/ \E u \in Versions : Prune(u)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Properties                                                              *)
(***************************************************************************)

\* Every config, setup's and the person's, starts a copy that is in place, at every step.
NoDanglingEntry == Started(entry, hand) \subseteq copies

\* An uninstall of every agent that did all it planned, with no server of the person's starting a copy
\* when it planned or when it ends, leaves no copy and no work folder behind.
UninstallLeavesNothing ==
    [][(Finish /\ run.kind = "uninstall" /\ run.clients = Clients /\ ok /\ run.handAtPlan = None /\ hand = None)
        => (copies' = {} /\ ~work')]_vars

=============================================================================
