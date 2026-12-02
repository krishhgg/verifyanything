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
(*   - a launcher name ("copy" or "local"): setup wrote this entry. An    *)
(*     npx entry an older version of setup wrote counts the same way;    *)
(*   - a tuned launcher ("copy+s", "local+s"): setup's entry with a       *)
(*     setting the person added to it, such as env vars or a longer       *)
(*     timeout;                                                            *)
(*   - a person value ("p1", "p2"): the person or another tool wrote it;  *)
(*   - Hidden: the person wrote VA in a form a line scanner can miss, such *)
(*     as an inline table or a header with a trailing comment (Codex);    *)
(*   - Absent: no entry.                                                   *)
(* The person never writes a launcher value, and tunes only an entry       *)
(* setup wrote, so every launcher value in the file, tuned or not, started *)
(* as setup's. The properties rely on that. The code knows a launcher      *)
(* value as setup's whichever launcher the current run uses (isOurs and    *)
(* runsACheckout), so Classify does not look at the run's launcher. That   *)
(* holds while a local entry's checkout is still there, or its path names  *)
(* the package. BugOwnershipByLauncher switches it off.                    *)
(*                                                                         *)
(* Setup records what the file was before its first change: a backup of   *)
(* the file, or, for a file it creates, a note that there was none.  The  *)
(* model writes both as `backup`, the second with file = Missing.          *)
(* Uninstall writes that original back when nothing else changed, and     *)
(* drops the record once the file matches it.                              *)
(*                                                                         *)
(* Each Bug* constant switches on one bug. Ten are bugs setup had; five   *)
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
    BugDirectWrite,      \* write the config in place instead of temp file plus rename
    BugNoRestore,        \* uninstall only cuts its entry out and keeps the backup for good
    BugRestoreAlways,    \* uninstall writes the backup back even when other entries changed
    BugDropUnverified,   \* uninstall deletes the backup without checking the file matches it
    BugNoLeftoverCleanup,\* uninstall ignores a backup a killed uninstall left behind
    BugCliNoBackup,      \* `claude mcp add` runs without a backup of ~/.claude.json first
    BugReplaceEntry,     \* an update writes setup's whole entry, dropping the person's settings
    BugCliReadd,         \* an update through the claude CLI runs `claude mcp remove`, then `add`
    BugOwnershipByLauncher \* a local entry read by a run with the copy launcher counts as the person's

ASSUME Method \in {"edit", "cli"}
ASSUME MaxRuns \in Nat /\ MaxEdits \in Nat

VA == "verifyanything"
Others == {"other"}
Names == {VA} \cup Others
Absent == "absent"
Hidden == "hidden"
PersonValues == {"p1", "p2"}
Launchers == {"copy", "local"}
\* Setup's entry with a setting the person added to it.
Tune(l) == IF l = "copy" THEN "copy+s" ELSE "local+s"
Tuned == {Tune(l) : l \in Launchers}
\* Every entry that started as setup's.
SetupValues == Launchers \cup Tuned
LauncherOf(v) == IF v \in {"copy", "copy+s"} THEN "copy" ELSE "local"
\* Setup's entry pointed at launcher l, with the person's setting if it had one.
Relaunch(v, l) == IF v \in Tuned THEN Tune(l) ELSE l
Values == {Absent, Hidden} \cup PersonValues \cup SetupValues

\* A file is missing, readable ("ok"), or broken. "malformed" is the person's typo.
\* "partial" is a write cut short. "duplicate" has two definitions of VA, which
\* JSON parsers silently merge and TOML parsers reject.
Kinds == {"missing", "ok", "malformed", "partial", "duplicate"}
EmptyCfg == [n \in Names |-> Absent]
Missing == [kind |-> "missing", cfg |-> EmptyCfg]
NoBackup == [state |-> "none", file |-> Missing]
NoSnap == [has |-> FALSE, file |-> Missing, backup |-> NoBackup, launcher |-> "copy", force |-> FALSE]

VARIABLES
    file,       \* the config file
    backup,     \* <config>.va.backup
    pc,         \* where the current run is
    run,        \* [kind, force, launcher] of the current run
    planFile,   \* the file as planSetup/planUninstall read it
    seen,       \* the file as apply read it, which the edit starts from
    seenClass,  \* how apply classified the entry under VA
    orig,       \* the backup as apply read it, which uninstall restores from
    snap,       \* file and backup after the last setup run, for SetupTwiceIsOnce
    done,       \* how the step that just happened ended a run, or ""
    runs, edits

vars == <<file, backup, pc, run, planFile, seen, seenClass, orig, snap, done, runs, edits>>

FileT == [kind: Kinds, cfg: [Names -> Values]]
TypeOK ==
    /\ file \in FileT
    /\ backup \in [state: {"none", "partial", "whole"}, file: FileT]
    /\ pc \in {"idle", "planned", "read", "backingUp", "backedUp", "writing", "removed", "written", "checked"}
    /\ run \in [kind: {"setup", "uninstall"}, force: BOOLEAN, launcher: Launchers]
    /\ seenClass \in {"none", "ours", "foreign", "hidden", "unreadable"}
    /\ done \in {"", "setup", "uninstall", "crash"}

\* What the code concludes about the entry under VA (readRegistration), in a
\* run whose launcher is l. With BugOwnershipByLauncher, a local entry from a
\* checkout whose path does not name the package reads as the person's to a
\* run with the copy launcher, as isOurs did before runsACheckout.
Classify(f, l) ==
    IF f.kind = "missing" THEN "none"
    ELSE IF f.kind # "ok" THEN "unreadable"
    ELSE LET v == f.cfg[VA] IN
        IF v = Absent THEN "none"
        ELSE IF v \in SetupValues /\ BugOwnershipByLauncher /\ LauncherOf(v) = "local" /\ l = "copy" THEN "foreign"
        ELSE IF v \in SetupValues THEN (IF BugMissOwnBlock THEN "none" ELSE "ours")
        ELSE IF v = Hidden THEN (IF BugMissHidden THEN "none" ELSE "hidden")
        ELSE IF BugHeaderOwnership THEN "ours" ELSE "foreign"

Init ==
    /\ file \in {Missing} \cup {[kind |-> "ok", cfg |-> c] : c \in [Names -> {Absent} \cup PersonValues]}
    /\ backup = NoBackup
    /\ pc = "idle"
    /\ run = [kind |-> "setup", force |-> FALSE, launcher |-> "copy"]
    /\ planFile = Missing
    /\ seen = Missing
    /\ seenClass = "none"
    /\ orig = NoBackup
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
    /\ UNCHANGED <<backup, pc, run, planFile, seen, seenClass, orig, runs>>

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

\* The person adds a setting to setup's entry, such as env vars with a PATH.
PersonTunes ==
    /\ CanEdit
    /\ file.kind = "ok"
    /\ file.cfg[VA] \in Launchers
    /\ PersonWrites([file EXCEPT !.cfg[VA] = Tune(@)])

PersonBreaks == CanEdit /\ file.kind = "ok" /\ PersonWrites([file EXCEPT !.kind = "malformed"])
PersonFixes == CanEdit /\ file.kind = "malformed" /\ PersonWrites([file EXCEPT !.kind = "ok"])
PersonDeletesFile == CanEdit /\ file.kind # "missing" /\ PersonWrites(Missing)

\* The person deletes setup's backup or record by hand, as a "kept the backup"
\* message invites them to once they have checked the file.
PersonDeletesBackup ==
    /\ CanEdit
    /\ backup.state = "whole"
    /\ backup' = NoBackup
    /\ edits' = edits + 1
    /\ snap' = NoSnap
    /\ done' = ""
    /\ UNCHANGED <<file, pc, run, planFile, seen, seenClass, orig, runs>>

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
    /\ UNCHANGED <<file, backup, seen, seenClass, orig, edits>>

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
    /\ orig' = NoBackup

\* A record a killed uninstall left: the file matches it, or both are gone.
\* planUninstall offers to delete it (leftoverRecord); applyActions checks again.
Leftover(cls) ==
    /\ ~BugNoLeftoverCleanup
    /\ run.kind = "uninstall"
    /\ cls \in {"none", "foreign"}
    /\ backup.state = "whole"
    /\ file = backup.file

\* applyActions starts: read the file and decide whether to change it.
ApplyRead ==
    /\ pc = "planned"
    /\ LET view == IF BugTrustPlan THEN planFile ELSE file
           cls == Classify(view, run.launcher)
           broken == file.kind \notin {"missing", "ok"}
           blocked == run.kind = "setup" /\ (cls \in {"unreadable", "hidden"} \/ (cls = "foreign" /\ ~run.force))
           upToDate == run.kind = "setup" /\ cls = "ours" /\ LauncherOf(view.cfg[VA]) = run.launcher
           nothingToDo == run.kind = "uninstall" /\ cls # "ours"
       IN IF broken \/ blocked \/ upToDate \/ nothingToDo
          THEN /\ Finish
               /\ backup' = IF nothingToDo /\ ~broken /\ Leftover(cls) THEN NoBackup ELSE backup
               /\ UNCHANGED <<file, run, runs, edits>>
          ELSE /\ pc' = "read"
               /\ seen' = file
               /\ seenClass' = cls
               /\ orig' = backup
               /\ done' = ""
               /\ UNCHANGED <<file, backup, run, planFile, snap, runs, edits>>

\* The record is taken only if none exists, so it keeps the first original.
\* For a missing file it notes that setup is about to create the file. The
\* claude CLI creates and owns ~/.claude.json, so that path backs up only a
\* file that exists.
WantBackup ==
    /\ backup.state = "none"
    /\ seen.kind \in (IF Method = "edit" THEN {"ok", "missing"} ELSE {"ok"})
    /\ (BugBackupAnyFile \/ seenClass \in {"none", "foreign"})
    /\ ~(Method = "cli" /\ BugCliNoBackup)

BackupStart ==
    /\ pc = "read"
    /\ IF WantBackup
       THEN /\ pc' = "backingUp"
            \* In place, the backup exists and is incomplete until the copy ends.
            \* With a temp file, nothing named .va.backup exists yet.
            /\ backup' = IF BugDirectBackupCopy THEN [state |-> "partial", file |-> Missing] ELSE backup
       ELSE /\ pc' = "backedUp"
            /\ UNCHANGED backup
    /\ done' = ""
    /\ UNCHANGED <<file, run, planFile, seen, seenClass, orig, snap, runs, edits>>

BackupFinish ==
    /\ pc = "backingUp"
    /\ backup' = [state |-> "whole", file |-> seen]
    /\ pc' = "backedUp"
    /\ done' = ""
    /\ UNCHANGED <<file, run, planFile, seen, seenClass, orig, snap, runs, edits>>

\* Uninstall gives back the original when the person changed nothing but
\* setup's entry since setup took the record (removeEntry). For a file setup
\* created, the original is Missing: uninstall deletes the file.
Restorable ==
    /\ ~BugNoRestore
    /\ orig.state = "whole"
    /\ (BugRestoreAlways \/ \A n \in Others : seen.cfg[n] = orig.file.cfg[n])

\* The file apply writes, computed from what it read. An update of setup's own
\* entry changes its command and args and keeps the rest (relaunch in
\* clients.ts); any other write puts setup's whole entry in place.
NewFile ==
    IF run.kind = "uninstall"
    THEN IF Restorable THEN orig.file ELSE [kind |-> "ok", cfg |-> [seen.cfg EXCEPT ![VA] = Absent]]
    ELSE IF seen.cfg[VA] = Hidden \/ (BugMissOwnBlock /\ seen.cfg[VA] \in SetupValues)
    \* The scanner did not see the existing definition, so it appends a second one.
    THEN [kind |-> "duplicate", cfg |-> seen.cfg]
    ELSE IF seenClass = "ours" /\ ~BugReplaceEntry
    THEN [kind |-> "ok", cfg |-> [seen.cfg EXCEPT ![VA] = Relaunch(@, run.launcher)]]
    ELSE [kind |-> "ok", cfg |-> [seen.cfg EXCEPT ![VA] = run.launcher]]

\* Through the claude CLI, setup adds an entry with `claude mcp add` and removes
\* one with `claude mcp remove`. It updates its own entry by editing the file,
\* since the CLI cannot change an entry in place.
CliUpdate == run.kind = "setup" /\ seenClass = "ours" /\ ~BugCliReadd
UsesCli == Method = "cli" /\ ~CliUpdate

WriteStart ==
    /\ pc = "backedUp"
    /\ ~UsesCli
    /\ pc' = "writing"
    \* In place, the file is half written until the write ends. With a temp
    \* file, the config is untouched until the rename.
    /\ file' = IF BugDirectWrite THEN [file EXCEPT !.kind = "partial"] ELSE file
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, orig, snap, runs, edits>>

WriteFinish ==
    /\ pc = "writing"
    /\ file' = NewFile
    /\ pc' = "written"
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, orig, snap, runs, edits>>

\* `claude mcp remove` then `claude mcp add`, each a whole write by Claude Code,
\* after the backup.
CliRemove ==
    /\ pc = "backedUp"
    /\ UsesCli
    /\ file' = IF seenClass = "none" THEN file ELSE [file EXCEPT !.cfg[VA] = Absent]
    /\ pc' = IF run.kind = "setup" THEN "removed" ELSE "written"
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, orig, snap, runs, edits>>

CliAdd ==
    /\ pc = "removed"
    /\ file.kind \in {"missing", "ok"}
    /\ file.cfg[VA] = Absent
    /\ file' = [kind |-> "ok", cfg |-> [file.cfg EXCEPT ![VA] = run.launcher]]
    /\ pc' = "written"
    /\ done' = ""
    /\ UNCHANGED <<backup, run, planFile, seen, seenClass, orig, snap, runs, edits>>

\* Uninstall reads the file back and deletes the record only once the file
\* matches it byte for byte. Only the edit path keeps records here.
CheckRestore ==
    /\ pc = "written"
    /\ run.kind = "uninstall"
    /\ pc' = "checked"
    /\ backup' = IF backup.state = "whole" /\ (file = backup.file \/ BugDropUnverified) THEN NoBackup ELSE backup
    /\ done' = ""
    /\ UNCHANGED <<file, run, planFile, seen, seenClass, orig, snap, runs, edits>>

\* applyActions reads the file back after writing it. A failed readback is
\* reported to the person; it changes no file, so it ends the run like a success.
Readback ==
    /\ \/ pc = "written" /\ run.kind = "setup"
       \/ pc = "checked"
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
    /\ orig' = NoBackup
    /\ UNCHANGED <<file, backup, run, snap, runs, edits>>

\* Lets a finished behavior stutter instead of reporting a deadlock.
Idle == pc = "idle" /\ runs = MaxRuns /\ UNCHANGED vars

ToolStep == ApplyRead \/ BackupStart \/ BackupFinish \/ WriteStart \/ WriteFinish \/ CliRemove \/ CliAdd \/ CheckRestore \/ Readback \/ Crash

Next ==
    \/ \E k \in {"setup", "uninstall"}, f \in BOOLEAN, l \in Launchers :
           (k = "setup" \/ (~f /\ l = "copy")) /\ Plan(k, f, l)
    \/ ToolStep
    \/ \E n \in Names, v \in PersonValues \cup {Hidden} : PersonSet(n, v)
    \/ \E n \in Names : PersonDelete(n)
    \/ PersonTunes \/ PersonBreaks \/ PersonFixes \/ PersonDeletesFile \/ PersonDeletesBackup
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
\*    it was when uninstall read the file. Under VA it puts back what setup
\*    found there, which is nothing unless `setup --force` replaced an entry.
UninstallRestores ==
    [][(done' = "uninstall" /\ seen.kind = "ok") =>
        /\ \A n \in Others : file'.cfg[n] = seen.cfg[n]
        /\ IF seen.cfg[VA] \in SetupValues
           THEN file'.cfg[VA] \in {Absent, orig.file.cfg[VA]} \ SetupValues
           ELSE file'.cfg[VA] = seen.cfg[VA]]_vars

\* 11. A finished uninstall leaves no entry setup wrote in a file it could read,
\*     whichever launcher the uninstall run uses.
UninstallRemovesEntry ==
    [][(done' = "uninstall" /\ file'.kind = "ok") => file'.cfg[VA] \notin SetupValues]_vars

\* 6. When the person changed nothing but setup's entry, uninstall leaves the
\*    file exactly as setup found it, a missing file included. Through the
\*    claude CLI that holds only when setup found no entry under VA: `claude
\*    mcp remove` cannot put back an entry `setup --force` replaced. The
\*    backup keeps it.
UninstallGivesBack ==
    [][(done' = "uninstall" /\ seen.kind = "ok" /\ orig.state = "whole"
         /\ \A n \in Others : seen.cfg[n] = orig.file.cfg[n]
         /\ (Method = "edit" \/ orig.file.cfg[VA] = Absent))
        => file' = orig.file]_vars

\* 9. Setup changes a file the person wrote only once a whole backup of it exists.
BackupBeforeChange ==
    [][(ToolStep /\ run.kind = "setup" /\ file' # file /\ seen.kind = "ok" /\ seen.cfg[VA] \notin SetupValues)
        => backup.state = "whole"]_vars

\* 10. No setup step drops a setting the person added to setup's entry. Setup
\*     takes no backup of a file that already holds its entry, so the setting
\*     has no other copy. Only uninstall, which removes the entry, takes it out.
KeepsSettings ==
    [][(ToolStep /\ run.kind = "setup" /\ file.kind = "ok" /\ file.cfg[VA] \in Tuned) => file'.cfg[VA] \in Tuned]_vars

\* 7. A record goes only when the file matches it, so the person's original
\*    always survives somewhere: in the file or in the backup.
RecordDroppedOnlyWhenRestored ==
    [][(ToolStep /\ backup.state = "whole" /\ backup'.state = "none") => file' = backup.file]_vars

\* 8. A finished uninstall leaves no record the file already matches.
NoLeftoverRecord ==
    [][done' = "uninstall" => ~(backup'.state = "whole" /\ backup'.file = file')]_vars

\* 4. The backup is a whole copy of a file setup had not written its entry into,
\*    or a note that the file did not exist. A copy in progress is incomplete;
\*    it only counts once the run stops there.
BackupIsOriginal ==
    /\ pc # "backingUp" => backup.state # "partial"
    /\ backup.state = "whole" => (backup.file.kind \in {"ok", "missing"} /\ backup.file.cfg[VA] \notin SetupValues)

\* 5. A run never leaves a half-written config or two definitions of VA.
ConfigStaysValid ==
    /\ pc # "writing" => file.kind # "partial"
    /\ file.kind # "duplicate"

=============================================================================
