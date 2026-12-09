---------------------------- MODULE CanFailRepos ----------------------------
(***************************************************************************)
(* can-fail runs and check runs in two folders, one inside the other: a   *)
(* superproject and its submodule, a repo and a clone inside it, or       *)
(* outside git a folder and a subfolder where va ran on its own.  Each    *)
(* folder keeps its own lock and its own check-run records in             *)
(* .verify/can-fail.lock, and a check in either folder can read the files *)
(* of both: a test in the superproject imports the submodule's code, and  *)
(* a test in the subfolder can read the files above it.                  *)
(*                                                                         *)
(* CanFail.tla models one folder: its generation lock, recovery, and      *)
(* edits.  This model takes each lock as one step, as CanFailCore.tla     *)
(* does, and checks how the two folders find and see each other.          *)
(*                                                                         *)
(* An agent writes its own file first, its lock generation or its         *)
(* check-run record, and only then looks for the other folder             *)
(* (relatedRoots in canFail.ts).  Looking up is cheap: an agent in Inner  *)
(* finds Outer once Outer's lock folder exists, and leaves a pointer to   *)
(* Inner in it (announce).  Looking down reads those pointers.  The first *)
(* agent in Outer whose lock folder has no "walked" mark also walks the   *)
(* folders below for lock folders made before, writes a pointer for each, *)
(* and then the mark.  Then the agent reads what it found.  A check run   *)
(* refuses while either folder has a live can-fail run or a break on disk *)
(* (assertNoBreakOnDisk).  A can-fail run refuses on the same, then waits *)
(* for the check runs of both folders (waitForCheckRuns).  A run breaks   *)
(* only files of its own repository (assertOwnFiles).                    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Outer, Inner,                 \* the two folders, each with its own .verify; Inner is inside Outer
    OuterFiles, InnerFiles,       \* the files of each folder's repository
    OuterRuns, InnerRuns,         \* can-fail runs in each folder
    OuterCheckers, InnerCheckers, \* check runs in each folder
    Nobody,
    MaxKills,
    \* Seeded bugs.  All FALSE is the code as it is.
    CrossRepoBreak,   \* a run in Outer may break a file of Inner's repository, as the code on main did
    OwnRootOnly,      \* nobody looks at the other folder, as the code on main did
    FindFirst,        \* an agent looks for the other folder before it writes its own file
    NoWalk,           \* Outer only reads pointers and never walks for lock folders made before its own
    MarkBeforeWalk,   \* the walked mark is written before the walk and its pointers
    PointersBeforeMark, \* Outer reads its pointers before the walked mark, as the first draft of this code did
    DrainOwnOnly,     \* a can-fail run waits only for the check runs of its own folder
    IgnoreOtherLock   \* a can-fail run never reads the other folder's lock

Repos == {Outer, Inner}
Files == OuterFiles \cup InnerFiles
Runs == OuterRuns \cup InnerRuns
Checkers == OuterCheckers \cup InnerCheckers
Agents == Runs \cup Checkers
Home(a) == IF a \in OuterRuns \cup OuterCheckers THEN Outer ELSE Inner
FilesOf(d) == IF d = Outer THEN OuterFiles ELSE InnerFiles

\* A run breaks files of its own repository (assertOwnFiles).  With CrossRepoBreak, a run in Outer can reach any file.
MayBreak(r) == IF CrossRepoBreak /\ Home(r) = Outer THEN Files ELSE FilesOf(Home(r))

Orig == [k |-> "orig", r |-> Nobody]
Brk(r) == [k |-> "break", r |-> r]
Content == {Orig} \cup {Brk(r) : r \in Runs}

Final == {"done", "aborted"}

VARIABLES
    disk,     \* [Files -> Content]
    pc,       \* [Agents -> step]
    tgt,      \* [Runs -> SUBSET Files]: the files each run's break touches
    snap,     \* [Runs -> [Files -> Content]]: what each run read before its break
    holder,   \* [Repos -> Runs \cup {Nobody}]: the run that holds each folder's lock
    journal,  \* [Repos -> SUBSET Files]: the files the holder's break may be on, recorded before it writes them
    lockdir,  \* SUBSET Repos: folders whose .verify/can-fail.lock exists; it is never removed
    pointer,  \* BOOLEAN: Outer's lock folder holds a pointer to Inner
    walked,   \* BOOLEAN: Outer's lock folder holds the walked mark
    regs,     \* [Repos -> SUBSET Checkers]: check-run records in each folder
    found,    \* [Agents -> SUBSET Repos]: the other folders an agent found
    sawmark,  \* [Agents -> BOOLEAN]: whether an agent in Outer saw the walked mark when it read it
    toread,   \* [Agents -> SUBSET Repos]: locks the agent has still to read
    dlist,    \* [Runs -> SUBSET Checkers]: check-run records a can-fail run listed and has not read yet
    down,     \* SUBSET Agents: killed agents
    kills

vars == <<disk, pc, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, sawmark, toread, dlist, down, kills>>
others == <<disk, tgt, snap, holder, journal, regs, dlist, down, kills, sawmark>>

Alive(a) == a \notin down

\* A folder whose lock is held by a live run, or whose dead holder's break is still on disk.
Blocks(d) ==
    /\ holder[d] # Nobody
    /\ \/ Alive(holder[d])
       \/ \E f \in journal[d] : disk[f] = Brk(holder[d])

\* Where an agent goes once it has written its own file, and once it has found the other folder.  With
\* FindFirst it looks first, then writes its own file, then reads what it found.
AfterOwn(a) == IF FindFirst THEN (IF a \in Checkers THEN "cread" ELSE "rread") ELSE "find"
AfterFind(a) == IF FindFirst THEN (IF a \in Checkers THEN "creg" ELSE "lock") ELSE (IF a \in Checkers THEN "cread" ELSE "rread")

\* The locks an agent reads once it has found the other folder: a check run reads its own too.
Reads(a, f) == IF a \in Checkers THEN {Home(a)} \cup f ELSE IF IgnoreOtherLock THEN {} ELSE f

Init ==
    /\ disk = [f \in Files |-> Orig]
    /\ pc = [a \in Agents |-> "idle"]
    /\ tgt \in [Runs -> SUBSET Files \ {{}}]
    /\ \A r \in Runs : tgt[r] \subseteq MayBreak(r)
    /\ snap = [r \in Runs |-> [f \in Files |-> Orig]]
    /\ holder = [d \in Repos |-> Nobody]
    /\ journal = [d \in Repos |-> {}]
    /\ lockdir = {}
    /\ pointer = FALSE
    /\ walked = FALSE
    /\ regs = [d \in Repos |-> {}]
    /\ found = [a \in Agents |-> {}]
    /\ sawmark = [a \in Agents |-> FALSE]
    /\ toread = [a \in Agents |-> {}]
    /\ dlist = [r \in Runs |-> {}]
    /\ down = {}
    /\ kills = 0

(***************************************************************************)
(* relatedRoots in canFail.ts: the actions Find, ReadPointers, ReadMark,  *)
(* Walk, and Mark.                                                         *)
(***************************************************************************)

\* An agent in Inner looks up: it finds Outer once Outer's lock folder exists, and leaves its pointer there.
\* An agent in Outer reads the walked mark, then its pointers (ReadPointers), and walks unless it saw the mark.
\* With PointersBeforeMark it reads them the other way round.
Find(a) ==
    /\ \/ pc[a] = "find"
       \/ pc[a] = "idle" /\ FindFirst
    /\ IF OwnRootOnly
         THEN /\ found' = [found EXCEPT ![a] = {}]
              /\ pc' = [pc EXCEPT ![a] = AfterFind(a)]
              /\ UNCHANGED <<pointer, sawmark>>
       ELSE IF Home(a) = Inner
         THEN /\ found' = [found EXCEPT ![a] = IF Outer \in lockdir THEN {Outer} ELSE {}]
              /\ pointer' = (pointer \/ Outer \in lockdir)
              /\ pc' = [pc EXCEPT ![a] = AfterFind(a)]
              /\ UNCHANGED sawmark
       ELSE IF PointersBeforeMark
         THEN /\ found' = [found EXCEPT ![a] = IF pointer THEN {Inner} ELSE {}]
              /\ pc' = [pc EXCEPT ![a] = "readmark"]
              /\ UNCHANGED <<pointer, sawmark>>
         ELSE /\ sawmark' = [sawmark EXCEPT ![a] = walked]
              /\ pc' = [pc EXCEPT ![a] = "readptrs"]
              /\ UNCHANGED <<pointer, found>>
    /\ toread' = toread
    /\ UNCHANGED <<disk, tgt, snap, holder, journal, regs, dlist, down, kills, lockdir, walked>>

\* After the mark and the pointers are read: walk unless the mark was there.
AfterRead(a) == IF sawmark'[a] \/ NoWalk THEN AfterFind(a) ELSE IF MarkBeforeWalk THEN "mark" ELSE "walk"

ReadPointers(a) ==
    /\ pc[a] = "readptrs"
    /\ found' = [found EXCEPT ![a] = IF pointer THEN {Inner} ELSE {}]
    /\ sawmark' = sawmark
    /\ pc' = [pc EXCEPT ![a] = AfterRead(a)]
    /\ UNCHANGED <<disk, tgt, snap, holder, journal, regs, dlist, down, kills, lockdir, pointer, walked, toread>>

ReadMark(a) ==
    /\ pc[a] = "readmark"
    /\ sawmark' = [sawmark EXCEPT ![a] = walked]
    /\ pc' = [pc EXCEPT ![a] = AfterRead(a)]
    /\ UNCHANGED <<disk, tgt, snap, holder, journal, regs, dlist, down, kills, lockdir, pointer, walked, found, toread>>

\* The walk: a lock folder below that exists now gets a pointer.  Only an agent whose own lock folder exists
\* writes into it; with FindFirst an agent can get here before that, and then only reads.
Walk(a) ==
    /\ pc[a] = "walk"
    /\ found' = [found EXCEPT ![a] = IF Inner \in lockdir THEN @ \cup {Inner} ELSE @]
    /\ pointer' = (pointer \/ (Inner \in lockdir /\ Outer \in lockdir))
    /\ pc' = [pc EXCEPT ![a] = IF MarkBeforeWalk THEN AfterFind(a) ELSE "mark"]
    /\ UNCHANGED <<others, lockdir, walked, toread>>

Mark(a) ==
    /\ pc[a] = "mark"
    /\ walked' = (walked \/ Outer \in lockdir)
    /\ pc' = [pc EXCEPT ![a] = IF MarkBeforeWalk THEN "walk" ELSE AfterFind(a)]
    /\ UNCHANGED <<others, lockdir, pointer, found, toread>>

(***************************************************************************)
(* A check run: guardCheckRun.                                             *)
(***************************************************************************)

\* It writes its record into its own folder's .verify/can-fail.lock/checks/, making the lock folder.
CReg(c) ==
    /\ \/ pc[c] = "idle" /\ ~FindFirst
       \/ pc[c] = "creg"
    /\ regs' = [regs EXCEPT ![Home(c)] = @ \cup {c}]
    /\ lockdir' = lockdir \cup {Home(c)}
    /\ pc' = [pc EXCEPT ![c] = AfterOwn(c)]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, pointer, walked, found, toread, dlist, down, kills>>

\* assertNoBreakOnDisk: the locks to read, its own and the other folder's if it found it.
CRead(c) ==
    /\ pc[c] = "cread"
    /\ toread' = [toread EXCEPT ![c] = Reads(c, found[c])]
    /\ pc' = [pc EXCEPT ![c] = "cread2"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, dlist, down, kills>>

\* Read one lock.  Refuse if it blocks.
CRead2(c) ==
    /\ pc[c] = "cread2"
    /\ IF toread[c] = {}
         THEN /\ pc' = [pc EXCEPT ![c] = "checking"]
              /\ UNCHANGED toread
         ELSE \E d \in toread[c] :
              IF Blocks(d)
                THEN /\ pc' = [pc EXCEPT ![c] = "cdone"]
                     /\ toread' = [toread EXCEPT ![c] = {}]
                ELSE /\ toread' = [toread EXCEPT ![c] = @ \ {d}]
                     /\ UNCHANGED pc
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, dlist, down, kills>>

\* The check's command runs.
CRun(c) ==
    /\ pc[c] = "checking"
    /\ pc' = [pc EXCEPT ![c] = "cdone"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

\* The finally block deletes its record.
CEnd(c) ==
    /\ pc[c] = "cdone"
    /\ regs' = [regs EXCEPT ![Home(c)] = @ \ {c}]
    /\ pc' = [pc EXCEPT ![c] = "done"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, found, toread, dlist, down, kills>>

(***************************************************************************)
(* A can-fail run: checkCanFail.                                           *)
(***************************************************************************)

\* acquireLock as one step, making the lock folder.  A dead holder's break is put back first, file by file,
\* only where the file still holds it.  A live holder: refuse.
Acquire(r) ==
    /\ \/ pc[r] = "idle" /\ ~FindFirst
       \/ pc[r] = "lock"
    /\ LET d == Home(r) IN
       /\ lockdir' = lockdir \cup {d}
       /\ IF holder[d] # Nobody /\ Alive(holder[d])
            THEN /\ pc' = [pc EXCEPT ![r] = "aborted"]
                 /\ UNCHANGED <<sawmark, disk, holder, journal>>
            ELSE /\ disk' = [f \in Files |->
                               IF holder[d] # Nobody /\ f \in journal[d] /\ disk[f] = Brk(holder[d])
                                 THEN snap[holder[d]][f] ELSE disk[f]]
                 /\ holder' = [holder EXCEPT ![d] = r]
                 /\ journal' = [journal EXCEPT ![d] = {}]
                 /\ pc' = [pc EXCEPT ![r] = AfterOwn(r)]
    /\ UNCHANGED <<sawmark, tgt, snap, pointer, walked, regs, found, toread, dlist, down, kills>>

\* assertRootClear on each folder it found: the locks to read.
RRead(r) ==
    /\ pc[r] = "rread"
    /\ toread' = [toread EXCEPT ![r] = Reads(r, found[r])]
    /\ pc' = [pc EXCEPT ![r] = "rread2"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, dlist, down, kills>>

\* Read one lock.  Refuse, and release its own lock, if it blocks.
RRead2(r) ==
    /\ pc[r] = "rread2"
    /\ IF toread[r] = {}
         THEN /\ pc' = [pc EXCEPT ![r] = "drain"]
              /\ UNCHANGED toread
         ELSE \E d \in toread[r] :
              IF Blocks(d)
                THEN /\ pc' = [pc EXCEPT ![r] = "release"]
                     /\ toread' = [toread EXCEPT ![r] = {}]
                ELSE /\ toread' = [toread EXCEPT ![r] = @ \ {d}]
                     /\ UNCHANGED pc
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, dlist, down, kills>>

\* waitForCheckRuns: list the check-run records of its own folder and of the folders it found.
DrainList(r) ==
    /\ pc[r] = "drain"
    /\ dlist' = [dlist EXCEPT ![r] = regs[Home(r)] \cup (IF DrainOwnOnly THEN {} ELSE UNION {regs[d] : d \in found[r]})]
    /\ pc' = [pc EXCEPT ![r] = "dread"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, toread, down, kills>>

\* Read one record: gone, or its process is dead (delete it), or live (wait and list again, or give up).
DrainRead(r) ==
    /\ pc[r] = "dread"
    /\ IF dlist[r] = {}
         THEN /\ pc' = [pc EXCEPT ![r] = "snapshot"]
              /\ UNCHANGED <<sawmark, regs, dlist>>
         ELSE \E c \in dlist[r] :
              IF c \notin regs[Home(c)]
                THEN /\ dlist' = [dlist EXCEPT ![r] = @ \ {c}]
                     /\ UNCHANGED <<sawmark, pc, regs>>
              ELSE IF Alive(c)
                THEN /\ \/ pc' = [pc EXCEPT ![r] = "drain"]
                        \/ pc' = [pc EXCEPT ![r] = "release"]
                     /\ dlist' = [dlist EXCEPT ![r] = {}]
                     /\ UNCHANGED regs
              ELSE /\ regs' = [regs EXCEPT ![Home(c)] = @ \ {c}]
                   /\ dlist' = [dlist EXCEPT ![r] = @ \ {c}]
                   /\ UNCHANGED pc
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, found, toread, down, kills>>

\* Read each file the break touches.
Snapshot(r) ==
    /\ pc[r] = "snapshot"
    /\ snap' = [snap EXCEPT ![r] = [f \in Files |-> disk[f]]]
    /\ pc' = [pc EXCEPT ![r] = "clean"]
    /\ UNCHANGED <<sawmark, disk, tgt, holder, journal, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

CleanPass(r) ==
    /\ pc[r] = "clean"
    /\ pc' = [pc EXCEPT ![r] = "journal"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

Journal(r) ==
    /\ pc[r] = "journal"
    /\ journal' = [journal EXCEPT ![Home(r)] = tgt[r]]
    /\ pc' = [pc EXCEPT ![r] = "break"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

\* The break, written only over the bytes the snapshot holds.  CanFail.tla writes it file by file.
Break(r) ==
    /\ pc[r] = "break"
    /\ IF \A f \in tgt[r] : disk[f] = snap[r][f]
         THEN /\ disk' = [f \in Files |-> IF f \in tgt[r] THEN Brk(r) ELSE disk[f]]
              /\ pc' = [pc EXCEPT ![r] = "broken"]
         ELSE /\ pc' = [pc EXCEPT ![r] = "restore"]
              /\ UNCHANGED disk
    /\ UNCHANGED <<sawmark, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

BrokenPass(r) ==
    /\ pc[r] = "broken"
    /\ pc' = [pc EXCEPT ![r] = "restore"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

\* Put back each file that holds this run's break; then the lock records no break.
Restore(r) ==
    /\ pc[r] = "restore"
    /\ disk' = [f \in Files |-> IF f \in tgt[r] /\ disk[f] = Brk(r) THEN snap[r][f] ELSE disk[f]]
    /\ journal' = [journal EXCEPT ![Home(r)] = {}]
    /\ pc' = [pc EXCEPT ![r] = "release"]
    /\ UNCHANGED <<sawmark, tgt, snap, holder, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

Release(r) ==
    /\ pc[r] = "release"
    /\ holder' = [holder EXCEPT ![Home(r)] = Nobody]
    /\ pc' = [pc EXCEPT ![r] = "done"]
    /\ UNCHANGED <<sawmark, disk, tgt, snap, journal, lockdir, pointer, walked, regs, found, toread, dlist, down, kills>>

(***************************************************************************)
(* The environment: SIGKILL at any step.  A killed check run leaves its    *)
(* record, and a killed can-fail run its lock and its break.               *)
(***************************************************************************)
Kill(a) ==
    /\ kills < MaxKills
    /\ Alive(a) /\ pc[a] \notin Final \cup {"idle"}
    /\ down' = down \cup {a}
    /\ kills' = kills + 1
    /\ UNCHANGED <<sawmark, disk, pc, tgt, snap, holder, journal, lockdir, pointer, walked, regs, found, toread, dlist>>

Finished ==
    /\ \A a \in Agents : pc[a] \in Final \cup {"idle"} \/ ~Alive(a)
    /\ UNCHANGED vars

Next ==
    \/ Finished
    \/ \E a \in Agents : Alive(a) /\ (Find(a) \/ ReadPointers(a) \/ ReadMark(a) \/ Walk(a) \/ Mark(a))
    \/ \E c \in Checkers : Alive(c) /\ (CReg(c) \/ CRead(c) \/ CRead2(c) \/ CRun(c) \/ CEnd(c))
    \/ \E r \in Runs : Alive(r) /\ (Acquire(r) \/ RRead(r) \/ RRead2(r) \/ DrainList(r) \/ DrainRead(r)
                                    \/ Snapshot(r) \/ CleanPass(r) \/ Journal(r) \/ Break(r) \/ BrokenPass(r)
                                    \/ Restore(r) \/ Release(r))
    \/ \E a \in Agents : Kill(a)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Properties.                                                             *)
(***************************************************************************)
TypeOK ==
    /\ disk \in [Files -> Content]
    /\ holder \in [Repos -> Runs \cup {Nobody}]
    /\ lockdir \subseteq Repos
    /\ pointer \in BOOLEAN /\ walked \in BOOLEAN
    /\ down \subseteq Agents

\* A check's command never runs while a break is on disk in either folder.
ChecksIsolated == \A c \in Checkers : pc[c] = "checking" /\ Alive(c) => \A f \in Files : disk[f].k # "break"

\* A can-fail run's clean or broken pass never runs while another run's break is on disk.
PassesIsolated ==
    \A r \in Runs : pc[r] \in {"clean", "broken"} /\ Alive(r) =>
        \A f \in Files : disk[f].k = "break" => disk[f].r = r

\* Once no agent is running or killed, every file holds its original bytes.
NoLostContent == (down = {} /\ \A a \in Agents : pc[a] \in Final \cup {"idle"}) => \A f \in Files : disk[f] = Orig

=============================================================================
