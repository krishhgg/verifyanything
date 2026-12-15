---------------------------- MODULE ServerCopy ----------------------------
(***************************************************************************)
(* The copy of Verify Anything that setup keeps in a per-user folder, the  *)
(* fixed unversioned CLI launcher (<copyBase>/bin/va), setup's skills, the *)
(* launcher's recorded-skills metadata, and agent MCP configs.             *)
(*                                                                         *)
(* Code: src/setup/copy.ts (installCopy, removeCopy, installManagedLauncher*)
(* recordLauncherSkill, removeManagedLauncher) and src/setup/clients.ts    *)
(* (planSetup, planUninstall, recheck, applyActions).                      *)
(*                                                                         *)
(* c1 represents a default-path agent; c2 represents a custom-dir agent    *)
(* (such as CODEX_HOME) that a later uninstall from a clean shell only     *)
(* discovers via the launcher's recorded-skills metadata (`recorded`).     *)
(* MCP registration and skill installation are separate transitions that   *)
(* can succeed or fail independently.                                      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    MaxRuns,
    BugRegisterFirst,       \* write launcher/entries before installing the copy
    BugNoGate,              \* write launcher/entry even after the copy failed to install
    BugPruneByPlan,         \* delete planned copies without re-checking configs/launcher on disk
    BugIgnoreHand,          \* ignore hand-added configs when deciding nothing starts a copy
    BugNoPrune,             \* never delete an old copy
    BugIgnoreLauncher,      \* ignore the managed CLI launcher when deciding nothing starts a copy
    BugRemoveLauncherEarly, \* remove the managed CLI launcher even when a visible skill remains
    BugNoRecordSkill,       \* publish a skill without recording it in launcher metadata (S3)
    BugNoSkillRecheck       \* trust plan-time upToDate launcher without rechecking before skill install (S1)

Versions == {"v1", "v2"}
Clients == {"c1", "c2"}
Modes == {"cli", "mcp", "both"}
None == "none"

VARIABLES
    copies,    \* versions whose copy is in place, whole, with its marker
    work,      \* a work folder a killed run left
    entry,     \* [Clients -> Versions \cup {None}]: the copy each agent's MCP entry starts
    skill,     \* [Clients -> BOOLEAN]: whether setup's skill is installed for each agent
    recorded,  \* SUBSET Clients: skills recorded in .verifyanything-launcher.json
    launcher,  \* Versions \cup {None}: the copy the managed CLI launcher starts, or None
    hand,      \* the copy a server the person added by hand starts, or None
    run,       \* current run plan
    pc,        \* where the run is
    todoMcp,   \* clients whose MCP entry still needs to be updated/removed
    todoSkill, \* clients whose skill still needs to be installed/removed
    ok,        \* every step of the run so far did what the plan said
    runs

vars == <<copies, work, entry, skill, recorded, launcher, hand, run, pc, todoMcp, todoSkill, ok, runs>>

\* Skills visible to uninstall from a default shell: c1 by default path, c2 only via launcher metadata.
VisibleSkill(c, sk, rec) == (c = "c1" /\ sk[c]) \/ (c \in rec /\ sk[c])

\* The copies setup sees as started, subject to the seeded bug flags.
Named(e, h, l) ==
    ({e[c] : c \in Clients}
     \cup (IF BugIgnoreHand THEN {} ELSE {h})
     \cup (IF BugIgnoreLauncher THEN {} ELSE {l})) \ {None}

\* The copies actually started on disk, whatever setup looks at.
Started(e, h, l) == ({e[c] : c \in Clients} \cup {h, l}) \ {None}

NoRun == [
    kind |-> "none",
    mode |-> "cli",
    v |-> "v1",
    clients |-> {},
    planned |-> {},
    planInstallLauncher |-> FALSE,
    launcherUpToDate |-> FALSE,
    planRemoveLauncher |-> FALSE,
    handAtPlan |-> None
]

TypeOK ==
    /\ copies \subseteq Versions
    /\ work \in BOOLEAN
    /\ entry \in [Clients -> Versions \cup {None}]
    /\ skill \in [Clients -> BOOLEAN]
    /\ recorded \subseteq Clients
    /\ launcher \in Versions \cup {None}
    /\ hand \in Versions \cup {None}
    /\ pc \in {"idle", "plan", "install", "rename", "launcher", "register", "remove", "removeLauncher", "prune"}
    /\ todoMcp \subseteq Clients
    /\ todoSkill \subseteq Clients
    /\ ok \in BOOLEAN
    /\ runs \in 0..MaxRuns

Init ==
    /\ copies = {}
    /\ work = FALSE
    /\ entry = [c \in Clients |-> None]
    /\ skill = [c \in Clients |-> FALSE]
    /\ recorded = {}
    /\ launcher = None
    /\ hand = None
    /\ run = NoRun
    /\ pc = "idle"
    /\ todoMcp = {}
    /\ todoSkill = {}
    /\ ok = TRUE
    /\ runs = 0

\* Whether a setup run wants a managed CLI launcher.
SetupWantsLauncher(mode) == mode \in {"cli", "both"} \/ launcher # None

\* Expected entries, skills, and launcher once a run finishes as planned.
AfterEntry(kind, mode, v, S) ==
    [c \in Clients |->
        IF c \in S THEN
            IF kind = "setup" THEN
                IF mode \in {"mcp", "both"} \/ entry[c] # None THEN v ELSE entry[c]
            ELSE
                IF mode \in {"mcp", "both"} THEN None ELSE entry[c]
        ELSE entry[c]]

AfterSkill(kind, mode, S) ==
    [c \in Clients |->
        IF c \in S THEN
            IF kind = "setup" THEN (skill[c] \/ mode \in {"cli", "both"})
            ELSE (IF mode \in {"cli", "both"} THEN FALSE ELSE skill[c])
        ELSE skill[c]]

PlanRemovesLauncher(kind, mode, S) ==
    kind = "uninstall" /\ mode \in {"cli", "both"} /\ launcher # None
    /\ (BugRemoveLauncherEarly \/ \A c \in Clients : ~VisibleSkill(c, AfterSkill(kind, mode, S), recorded))

AfterLauncher(kind, mode, v, S) ==
    IF kind = "setup" THEN
        IF SetupWantsLauncher(mode) THEN v ELSE launcher
    ELSE
        IF PlanRemovesLauncher(kind, mode, S) THEN None ELSE launcher

\* planSetup and planUninstall: read configs, skills, and launcher, then plan unused copy removals.
Plan(kind, mode, v, S) ==
    /\ pc = "idle" /\ runs < MaxRuns
    /\ LET wantL == kind = "setup" /\ SetupWantsLauncher(mode)
           lUpToDate == wantL /\ launcher = v /\ launcher \in copies /\ (\A c \in Clients : skill[c] => c \in recorded)
           remL == PlanRemovesLauncher(kind, mode, S)
           ae == AfterEntry(kind, mode, v, S)
           al == AfterLauncher(kind, mode, v, S)
       IN run' = [
            kind |-> kind,
            mode |-> mode,
            v |-> v,
            clients |-> S,
            handAtPlan |-> hand,
            planInstallLauncher |-> wantL,
            launcherUpToDate |-> lUpToDate,
            planRemoveLauncher |-> remL,
            planned |-> IF BugNoPrune THEN {}
                        ELSE {u \in copies : u \notin Named(ae, hand, al) /\ (kind = "uninstall" \/ u # v)}
          ]
    /\ pc' = "plan"
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, todoMcp, todoSkill, ok, runs>>

\* The person approves the plan.
Approve ==
    /\ pc = "plan"
    /\ pc' = IF run.kind = "uninstall" THEN "remove"
             ELSE IF BugRegisterFirst THEN (IF run.planInstallLauncher THEN "launcher" ELSE "register")
             ELSE "install"
    /\ todoMcp' = IF run.kind = "setup" THEN {c \in run.clients : run.mode \in {"mcp", "both"} \/ entry[c] # None}
                  ELSE IF run.mode \in {"mcp", "both"} THEN run.clients ELSE {}
    /\ todoSkill' = IF run.mode \in {"cli", "both"} THEN run.clients ELSE {}
    /\ ok' = TRUE
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, runs>>

\* installCopy: copy every file into a work folder, then rename into place.
InstallCopy ==
    /\ pc = "install"
    /\ IF run.v \in copies
         THEN /\ pc' = IF BugRegisterFirst THEN "prune"
                       ELSE IF run.planInstallLauncher THEN "launcher" ELSE "register"
              /\ UNCHANGED work
         ELSE /\ pc' = "rename"
              /\ work' = TRUE
    /\ UNCHANGED <<copies, entry, skill, recorded, launcher, hand, run, todoMcp, todoSkill, ok, runs>>

Rename ==
    /\ pc = "rename"
    /\ copies' = copies \cup {run.v}
    /\ work' = FALSE
    /\ pc' = IF BugRegisterFirst THEN "prune"
             ELSE IF run.planInstallLauncher THEN "launcher" ELSE "register"
    /\ UNCHANGED <<entry, skill, recorded, launcher, hand, run, todoMcp, todoSkill, ok, runs>>

\* Copy install fails (e.g. full disk): work folder is deleted and the run continues.
InstallFails ==
    /\ pc \in {"install", "rename"}
    /\ run.v \notin copies
    /\ work' = FALSE
    /\ ok' = FALSE
    /\ pc' = IF BugRegisterFirst THEN "prune"
             ELSE IF run.planInstallLauncher THEN "launcher" ELSE "register"
    /\ UNCHANGED <<copies, entry, skill, recorded, launcher, hand, run, todoMcp, todoSkill, runs>>

\* install-launcher: installs/updates <copyBase>/bin/va, or rechecks an upToDate launcher.
InstallLauncher ==
    /\ pc = "launcher"
    /\ IF run.launcherUpToDate
         THEN /\ IF BugNoSkillRecheck \/ (launcher # None /\ launcher \in copies)
                   THEN UNCHANGED ok
                   ELSE ok' = FALSE
              /\ UNCHANGED <<launcher, recorded>>
         ELSE IF BugNoGate \/ BugRegisterFirst \/ run.v \in copies
                THEN /\ launcher' = run.v
                     /\ recorded' = recorded \cup {c \in Clients : skill[c]}
                     /\ UNCHANGED ok
                ELSE /\ ok' = FALSE
                     /\ UNCHANGED <<launcher, recorded>>
    /\ pc' = "register"
    /\ UNCHANGED <<copies, work, entry, skill, hand, run, todoMcp, todoSkill, runs>>

\* Launcher write fails on its own (e.g. permissions error).
LauncherFails ==
    /\ pc = "launcher"
    /\ ~run.launcherUpToDate
    /\ ok' = FALSE
    /\ pc' = "register"
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, todoMcp, todoSkill, runs>>

\* register-mcp for one client (independent of skill installation).
RegisterMcp(c) ==
    /\ pc = "register" /\ c \in todoMcp
    /\ IF BugNoGate \/ BugRegisterFirst \/ run.v \in copies
         THEN /\ entry' = [entry EXCEPT ![c] = run.v]
              /\ UNCHANGED ok
         ELSE /\ ok' = FALSE
              /\ UNCHANGED entry
    /\ todoMcp' = todoMcp \ {c}
    /\ UNCHANGED <<copies, work, skill, recorded, launcher, hand, run, pc, todoSkill, runs>>

\* register-mcp fails for one client.
McpFails(c) ==
    /\ pc = "register" /\ c \in todoMcp
    /\ todoMcp' = todoMcp \ {c}
    /\ ok' = FALSE
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, pc, todoSkill, runs>>

\* install-skill for one client: rechecks live launcher + copy and records ownership before publishing.
InstallSkill(c) ==
    /\ pc = "register" /\ c \in todoSkill
    /\ LET liveOk == IF BugNoSkillRecheck
                       THEN (run.launcherUpToDate \/ launcher # None)
                       ELSE (launcher # None /\ launcher \in copies)
       IN IF liveOk
            THEN /\ skill' = [skill EXCEPT ![c] = TRUE]
                 /\ recorded' = IF BugNoRecordSkill THEN recorded ELSE recorded \cup {c}
                 /\ UNCHANGED ok
            ELSE /\ ok' = FALSE
                 /\ UNCHANGED <<skill, recorded>>
    /\ todoSkill' = todoSkill \ {c}
    /\ UNCHANGED <<copies, work, entry, launcher, hand, run, pc, todoMcp, runs>>

\* install-skill fails (e.g. read-only launcher metadata prevents recording, or skill dir unwritable).
SkillFails(c) ==
    /\ pc = "register" /\ c \in todoSkill
    /\ todoSkill' = todoSkill \ {c}
    /\ ok' = FALSE
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, pc, todoMcp, runs>>

\* remove-mcp for one client (independent of skill removal).
RemoveMcp(c) ==
    /\ pc = "remove" /\ c \in todoMcp
    /\ entry' = [entry EXCEPT ![c] = None]
    /\ todoMcp' = todoMcp \ {c}
    /\ UNCHANGED <<copies, work, skill, recorded, launcher, hand, run, pc, todoSkill, ok, runs>>

RemoveMcpFails(c) ==
    /\ pc = "remove" /\ c \in todoMcp
    /\ todoMcp' = todoMcp \ {c}
    /\ ok' = FALSE
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, pc, todoSkill, runs>>

\* remove-skill for one client (independent of MCP removal).
RemoveSkill(c) ==
    /\ pc = "remove" /\ c \in todoSkill
    /\ skill' = [skill EXCEPT ![c] = FALSE]
    /\ todoSkill' = todoSkill \ {c}
    /\ UNCHANGED <<copies, work, entry, recorded, launcher, hand, run, pc, todoMcp, ok, runs>>

RemoveSkillFails(c) ==
    /\ pc = "remove" /\ c \in todoSkill
    /\ todoSkill' = todoSkill \ {c}
    /\ ok' = FALSE
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, pc, todoMcp, runs>>

StepsDone ==
    /\ pc \in {"register", "remove"} /\ todoMcp = {} /\ todoSkill = {}
    /\ pc' = IF pc = "register" THEN (IF BugRegisterFirst THEN "install" ELSE "prune")
             ELSE IF run.planRemoveLauncher THEN "removeLauncher" ELSE "prune"
    /\ UNCHANGED <<copies, work, entry, skill, recorded, launcher, hand, run, todoMcp, todoSkill, ok, runs>>

\* remove-launcher: re-checks visible skills on disk before deleting launcher and metadata.
RemoveLauncher ==
    /\ pc = "removeLauncher"
    /\ IF BugRemoveLauncherEarly \/ (\A c \in Clients : ~VisibleSkill(c, skill, recorded))
         THEN /\ launcher' = None
              /\ recorded' = {}
         ELSE UNCHANGED <<launcher, recorded>>
    /\ pc' = "prune"
    /\ UNCHANGED <<copies, work, entry, skill, hand, run, todoMcp, todoSkill, ok, runs>>

\* remove-copy for one planned copy: deleted when no config or launcher starts it now, kept otherwise.
Prune(u) ==
    /\ pc = "prune" /\ u \in run.planned /\ u \in copies
    /\ copies' = IF BugPruneByPlan \/ u \notin Named(entry, hand, launcher) THEN copies \ {u} ELSE copies
    /\ run' = [run EXCEPT !.planned = @ \ {u}]
    /\ UNCHANGED <<work, entry, skill, recorded, launcher, hand, pc, todoMcp, todoSkill, ok, runs>>

\* The run ends.
Finish ==
    /\ pc = "prune" /\ run.planned \cap copies = {}
    /\ work' = FALSE
    /\ pc' = "idle"
    /\ run' = NoRun
    /\ runs' = runs + 1
    /\ UNCHANGED <<copies, entry, skill, recorded, launcher, hand, todoMcp, todoSkill, ok>>

\* The process dies, or the person cancels at the prompt.
Crash ==
    /\ pc # "idle"
    /\ work' = (work \/ pc = "rename")
    /\ pc' = "idle"
    /\ run' = NoRun
    /\ todoMcp' = {}
    /\ todoSkill' = {}
    /\ runs' = runs + 1
    /\ UNCHANGED <<copies, entry, skill, recorded, launcher, hand, ok>>

\* The person edits configs, deletes a skill, or deletes an unused launcher while idle or waiting at the prompt.
PersonEdits ==
    /\ pc \in {"idle", "plan"}
    /\ \/ \E u \in copies : hand' = u /\ UNCHANGED <<entry, skill, launcher, recorded>>
       \/ hand' = None /\ UNCHANGED <<entry, skill, launcher, recorded>>
       \/ \E c \in Clients : entry' = [entry EXCEPT ![c] = None] /\ UNCHANGED <<hand, skill, launcher, recorded>>
       \/ \E c \in Clients : skill' = [skill EXCEPT ![c] = FALSE] /\ UNCHANGED <<entry, hand, launcher, recorded>>
       \/ (\A c \in Clients : ~skill[c]) /\ launcher' = None /\ recorded' = {} /\ UNCHANGED <<entry, hand, skill>>
    /\ UNCHANGED <<copies, work, run, pc, todoMcp, todoSkill, ok, runs>>

Next ==
    \/ \E k \in {"setup", "uninstall"}, m \in Modes, v \in Versions, S \in SUBSET Clients :
          S # {} /\ (k = "setup" \/ v = "v1") /\ Plan(k, m, v, S)
    \/ Approve \/ InstallCopy \/ Rename \/ InstallFails \/ InstallLauncher \/ LauncherFails
    \/ StepsDone \/ RemoveLauncher \/ Finish \/ Crash \/ PersonEdits
    \/ \E c \in Clients :
          RegisterMcp(c) \/ McpFails(c) \/ InstallSkill(c) \/ SkillFails(c)
       \/ RemoveMcp(c) \/ RemoveMcpFails(c) \/ RemoveSkill(c) \/ RemoveSkillFails(c)
    \/ \E u \in Versions : Prune(u)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Properties                                                              *)
(***************************************************************************)

\* Every MCP config (setup's and hand-added) and the managed CLI launcher starts a copy that is in place.
NoDanglingEntry == Started(entry, hand, launcher) \subseteq copies

\* Whenever any client has setup's skill installed, the managed CLI launcher exists (and by NoDanglingEntry, its copy does too).
NoSkillWithoutLauncher == (\E c \in Clients : skill[c]) => launcher # None

\* A full uninstall of every agent that did all it planned, with no hand-added server starting a copy,
\* leaves no copy, no managed launcher, and no work folder behind.
UninstallLeavesNothing ==
    [][(Finish /\ run.kind = "uninstall" /\ run.mode = "both" /\ run.clients = Clients /\ ok /\ run.handAtPlan = None /\ hand = None)
        => (copies' = {} /\ launcher' = None /\ ~work')]_vars

=============================================================================
