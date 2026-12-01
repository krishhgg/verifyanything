---------------------------- MODULE SetupConfig ----------------------------
(***************************************************************************)
(* How `va setup` and `va uninstall` change one agent config file:        *)
(* ~/.claude.json, ~/.codex/config.toml, or ~/.cursor/mcp.json.           *)
(*                                                                         *)
(* Code: src/setup/clients.ts. planSetup and planUninstall read the file   *)
(* and show a plan. applyActions runs after the person approves it.        *)
(*                                                                         *)
(* A config is a map from server names to entries. VA is our server name,  *)
(* "verifyanything". An entry is one of:                                  *)
(*   - a launcher name ("npx" or "local"): setup wrote this entry;        *)
(*   - a person value ("p1", "p2"): the person or another tool wrote it;  *)
(*   - Hidden: the person wrote VA in a form a line scanner can miss, such *)
(*     as an inline table or a header with a trailing comment (Codex);    *)
(*   - Absent: no entry.                                                   *)
(* The person never writes a launcher value, so every launcher value in    *)
(* the file was put there by setup. The properties rely on that.          *)
(*                                                                         *)
(* Each Bug* constant switches on one bug. Five are bugs setup had; two   *)
(* are seeded to prove a property can fail (see README.md). The main      *)
(* config sets them all to FALSE. Each <bug>.cfg sets one to TRUE and     *)
(* names the property TLC must report as broken.                           *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Method,              \* "edit": setup rewrites the file itself. "cli": `claude mcp remove/add`.
    MaxRuns,             \* setup or uninstall runs in one behavior
    MaxEdits,            \* edits the person makes in one behavior
    ConcurrentEdits,     \* TRUE: the person or their agent may edit while apply runs
    BugHeaderOwnership,  \* any [mcp_servers.verifyanything] table counts as ours (Codex)
    BugTrustPlan,        \* apply trusts what planSetup saw, not the file it is about to change
    BugMissOwnBlock,     \* the scanner misses setup's own table, so each run adds another
    BugMissHidden,       \* the scanner misses a Hidden entry and appends a second definition
    BugBackupAnyFile,    \* back up whatever the file holds, even an entry setup wrote
    BugDirectBackupCopy, \* copy the backup in place, so a crash leaves part of it
    BugDirectWrite       \* write the config in place instead of temp file plus rename

ASSUME Method \in {"edit", "cli"}
ASSUME MaxRuns \in Nat /\ MaxEdits \in Nat

VA == "verifyanything"
Others == {"other"}
Names == {VA} \cup Others
Absent == "absent"
Hidden == "hidden"
PersonValues == {"p1", "p2"}
Launchers == {"npx", "local"}
Values == {Absent, Hidden} \cup PersonValues \cup Launchers

\* A file is missing, readable ("ok"), or broken. "malformed" is the person's typo.
\* "partial" is a write cut short. "duplicate" has two definitions of VA, which
\* JSON parsers silently merge and TOML parsers reject.
Kinds == {"missing", "ok", "malformed", "partial", "duplicate"}
EmptyCfg == [n \in Names |-> Absent]
Missing == [kind |-> "missing", cfg |-> EmptyCfg]
NoBackup == [state |-> "none", file |-> Missing]
NoSnap == [has |-> FALSE, file |-> Missing, backup |-> NoBackup, launcher |-> "npx", force |-> FALSE]

VARIABLES
    file,       \* the config file
    backup,     \* <config>.va.backup
    pc,         \* where the current run is
    run,        \* [kind, force, launcher] of the current run
    planFile,   \* the file as planSetup/planUninstall read it
    seen,       \* the file as apply read it, which the edit starts from
    seenClass,  \* how apply classified the entry under VA
    snap,       \* file and backup after the last setup run, for SetupTwiceIsOnce
    done,       \* how the step that just happened ended a run, or ""
    runs, edits

vars == <<file, backup, pc, run, planFile, seen, seenClass, snap, done, runs, edits>>

FileT == [kind: Kinds, cfg: [Names -> Values]]
TypeOK ==
    /\ file \in FileT
    /\ backup \in [state: {"none", "partial", "whole"}, file: FileT]
    /\ pc \in {"idle", "planned", "read", "backingUp", "backedUp", "writing", "removed", "written"}
    /\ run \in [kind: {"setup", "uninstall"}, force: BOOLEAN, launcher: Launchers]
    /\ seenClass \in {"none", "ours", "foreign", "hidden", "unreadable"}
    /\ done \in {"", "setup", "uninstall", "crash"}

\* What the code concludes about the entry under VA (readRegistration).
Classify(f) ==
    IF f.kind = "missing" THEN "none"
    ELSE IF f.kind # "ok" THEN "unreadable"
    ELSE LET v == f.cfg[VA] IN
        IF v = Absent THEN "none"
        ELSE IF v \in Launchers THEN (IF BugMissOwnBlock THEN "none" ELSE "ours")
        ELSE IF v = Hidden THEN (IF BugMissHidden THEN "none" ELSE "hidden")
        ELSE IF BugHeaderOwnership THEN "ours" ELSE "foreign"

Init ==
    /\ file \in {Missing} \cup {[kind |-> "ok", cfg |-> c] : c \in [Names -> {Absent} \cup PersonValues]}
    /\ backup = NoBackup
    /\ pc = "idle"
    /\ run = [kind |-> "setup", force |-> FALSE, launcher |-> "npx"]
    /\ planFile = Missing
    /\ seen = Missing
    /\ seenClass = "none"
    /\ snap = NoSnap
    /\ done = ""
    /\ runs = 0
    /\ edits = 0

-----------------------------------------------------------------------------
(* The person edits the file by hand, or another tool does. *)

CanEdit == edits < MaxEdits /\ (pc \in {"idle", "planned"} \/ ConcurrentEdits)

PersonWrites(f) ==
    /\ file' = f
    /\ edits' = edits + 1
    /\ snap' = NoSnap
    /\ done' = ""
    /\ UNCHANGED <<backup, pc, run, planFile, seen, seenClass, runs>>

PersonSet(n, v) ==
    /\ CanEdit
    /\ file.kind \in {"missing", "ok"}
    /\ v \in PersonValues \/ (n = VA /\ v = Hidden)
    /\ file.cfg[n] # v
    /\ PersonWrites([kind |-> "ok", cfg |-> [file.cfg EXCEPT ![n] = v]])

PersonDelete(n) ==
    /\ CanEdit
    /\ file.kind = "ok"
    /\ file.cfg[n] # Absent
    /\ PersonWrites([file EXCEPT !.cfg[n] = Absent])

PersonBreaks == CanEdit /\ file.kind = "ok" /\ PersonWrites([file EXCEPT !.kind = "malformed"])
PersonFixes == CanEdit /\ file.kind = "malformed" /\ PersonWrites([file EXCEPT !.kind = "ok"])
PersonDeletesFile == CanEdit /\ file.kind # "missing" /\ PersonWrites(Missing)

-----------------------------------------------------------------------------
(* A setup or uninstall run. *)

\* planSetup / planUninstall: read the file and show the plan. The person may
\* take minutes to approve it, so edits can land before apply starts.
Plan(kind, force, launcher) ==
    /\ pc = "idle"
    /\ runs < MaxRuns
    /\ pc' = "planned"
    /\ run' = [kind |-> kind, force |-> force, launcher |-> launcher]
    /\ planFile' = file
    /\ runs' = runs + 1
    /\ done' = ""
    \* SetupTwiceIsOnce compares setup runs with the same arguments. Any other
    \* run in between, even one that crashes, may change the file, so it starts over.
    /\ snap' = IF kind = "setup" /\ snap.launcher = launcher /\ snap.force = force THEN snap ELSE NoSnap
    /\ UNCHANGED <<file, backup, seen, seenClass, edits>>

\* The run ends without a crash. A setup run records what it left, so the next
\* setup run with the same arguments can be compared against it.
Finish ==
    /\ pc' = "idle"
    /\ done' = run.kind
    \* Finishing steps leave the file and the backup as they are.
    /\ snap' = IF run.kind = "setup"
               THEN [has |-> TRUE, file |-> file, backup |-> backup, launcher |-> run.launcher, force |-> run.force]
               ELSE NoSnap
    /\ planFile' = Missing
    /\ seen' = Missing
    /\ seenClass' = "none"

\* applyActions starts: read the file and decide whether to change it.
ApplyRead ==
    /\ pc = "planned"
    /\ LET view == IF BugTrustPlan THEN planFile ELSE file
           cls == Classify(view)
           broken == file.kind \notin {"missing", "ok"}
           blocked == run.kind = "setup" /\ (cls \in {"unreadable", "hidden"} \/ (cls = "foreign" /\ ~run.force))
           upToDate == run.kind = "setup" /\ cls = "ours" /\ view.cfg[VA] = run.launcher
           nothingToDo == run.kind = "uninstall" /\ cls # "ours"
       IN IF broken \/ blocked \/ upToDate \/ nothingToDo
          THEN /\ Finish
               /\ UNCHANGED <<file, backup, run, runs, edits>>
          ELSE /\ pc' = "read"
               /\ seen' = file
               /\ seenClass' = cls
               /\ done' = ""
               /\ UNCHANGED <<file, backup, run, planFile, snap, runs, edits>>

\* The backup is taken only if none exists, so it keeps the first original.
WantBackup ==
    /\ backup.state = "none"
    /\ seen.kind = "ok"
    /\ (BugBackupAnyFile \/ seenClass \in {"none", "foreign"})

BackupStart ==
    /\ pc = "read"
    /\ Method = "edit"
    /\ IF WantBackup
       THEN /\ pc' = "backingUp"
            \* In place, the backup exists and is incomplete until the copy ends.
            \* With a temp file, nothing named .va.backup exists yet.
            /\ backup' = IF BugDirectBackupCopy THEN [state |-> "partial", file |-> Missing] ELSE backup
       ELSE /\ pc' = "backedUp"
            /\ UNCHANGED backup
    /\ done' = ""
    /\ UNCHANGED <<file, run, planFile, seen, seenClass, snap, runs, edits>>

BackupFinish ==
    /\ pc = "backingUp"
    /\ backup' = [state |-> "whole", file |-> seen]
    /\ pc' = "backedUp"
    /\ done' = ""
    /\ UNCHANGED <<file, run, planFile, seen, seenClass, snap, runs, edits>>

\* The file apply writes, computed from what it read.
NewFile ==
    IF run.kind = "uninstall"
    THEN [kind |-> "ok", cfg |-> [seen.cfg EXCEPT ![VA] = Absent]]
    ELSE IF seen.cfg[VA] = Hidden \/ (BugMissOwnBlock /\ seen.cfg[VA] \in Launchers)
    \* The scanner did not see the existing definition, so it appends a second one.
    THEN [kind |-> "duplicate", cfg |-> seen.cfg]
    ELSE [kind |-> "ok", cfg |-> [seen.cfg EXCEPT ![VA] = run.launcher]]

WriteStart ==
    /\ pc = "backedUp"
    /\ pc' = "writing"
    \* In place, the file is half written until the write ends. With a temp
    \* file, the config is untouched until the rename.
    /\ file' = IF BugDirectWrite THEN [file EXCEPT !.kind = "partial"] ELSE file
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, snap, runs, edits>>

WriteFinish ==
    /\ pc = "writing"
    /\ file' = NewFile
    /\ pc' = "written"
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, snap, runs, edits>>

\* `claude mcp remove` then `claude mcp add`, each a whole write by Claude Code.
\* Setup takes no backup on this path.
CliRemove ==
    /\ pc = "read"
    /\ Method = "cli"
    /\ file' = IF seenClass = "none" THEN file ELSE [file EXCEPT !.cfg[VA] = Absent]
    /\ pc' = IF run.kind = "setup" THEN "removed" ELSE "written"
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, snap, runs, edits>>

CliAdd ==
    /\ pc = "removed"
    /\ file.kind \in {"missing", "ok"}
    /\ file.cfg[VA] = Absent
    /\ file' = [kind |-> "ok", cfg |-> [file.cfg EXCEPT ![VA] = run.launcher]]
    /\ pc' = "written"
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, snap, runs, edits>>

\* applyActions reads the file back after writing it. A failed readback is
\* reported to the person; it changes no file, so it ends the run like a success.
Readback ==
    /\ pc = "written"
    /\ Finish
    /\ UNCHANGED <<file, backup, run, runs, edits>>

\* The process dies, or the person cancels at the prompt. Whatever was on disk
\* stays there; temp files are ignored by every later step.
Crash ==
    /\ pc # "idle"
    /\ pc' = "idle"
    /\ done' = "crash"
    /\ planFile' = Missing
    /\ seen' = Missing
    /\ seenClass' = "none"
    /\ UNCHANGED <<file, backup, run, snap, runs, edits>>

\* Lets a finished behavior stutter instead of reporting a deadlock.
Idle == pc = "idle" /\ runs = MaxRuns /\ UNCHANGED vars

ToolStep == ApplyRead \/ BackupStart \/ BackupFinish \/ WriteStart \/ WriteFinish \/ CliRemove \/ CliAdd \/ Readback \/ Crash

Next ==
    \/ \E k \in {"setup", "uninstall"}, f \in BOOLEAN, l \in Launchers :
           (k = "setup" \/ (~f /\ l = "npx")) /\ Plan(k, f, l)
    \/ ToolStep
    \/ \E n \in Names, v \in PersonValues \cup {Hidden} : PersonSet(n, v)
    \/ \E n \in Names : PersonDelete(n)
    \/ PersonBreaks \/ PersonFixes \/ PersonDeletesFile
    \/ Idle

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties *)

IsPerson(v) == v \in PersonValues \cup {Hidden}

\* 1. Setup and uninstall never remove or change an entry they did not create.
\*    The one exception: `setup --force` may replace a person's entry under VA.
NoClobber ==
    [][ToolStep =>
        /\ (file.kind = "malformed" => file' = file)
        /\ \A n \in Others : file'.cfg[n] = file.cfg[n]
        /\ IsPerson(file.cfg[VA]) =>
               (file'.cfg[VA] = file.cfg[VA] \/ (run.kind = "setup" /\ run.force))
      ]_vars

\* 2. Running setup again with the same arguments changes nothing, even when
\*    runs with those arguments crashed in between.
SetupTwiceIsOnce ==
    [][(done' = "setup" /\ snap.has /\ snap.launcher = run.launcher /\ snap.force = run.force)
         => (file' = snap.file /\ backup' = snap.backup)]_vars

\* 3. Uninstall removes setup's entry and leaves every other entry exactly as
\*    it was when uninstall read the file.
UninstallRestores ==
    [][(done' = "uninstall" /\ seen.kind = "ok") =>
        \A n \in Names :
            IF n = VA /\ seen.cfg[VA] \in Launchers
            THEN file'.cfg[VA] = Absent
            ELSE file'.cfg[n] = seen.cfg[n]]_vars

\* 4. The backup is a whole copy of a file setup had not written its entry into.
\*    A copy in progress is incomplete; it only counts once the run stops there.
BackupIsOriginal ==
    /\ pc # "backingUp" => backup.state # "partial"
    /\ backup.state = "whole" => (backup.file.kind = "ok" /\ backup.file.cfg[VA] \notin Launchers)

\* 5. A run never leaves a half-written config or two definitions of VA.
ConfigStaysValid ==
    /\ pc # "writing" => file.kind # "partial"
    /\ file.kind # "duplicate"

=============================================================================
