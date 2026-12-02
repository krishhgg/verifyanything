--------------------------- MODULE CanFailCoreProof ---------------------------
(***************************************************************************)
(* TLAPS proofs for CanFailCore: Inv is an inductive invariant, so it      *)
(* holds in every reachable state for any sets Files, Runs, and Values.    *)
(* NoLostContent, Recoverable, and SafeRestore follow from it.             *)
(***************************************************************************)
EXTENDS CanFailCore, TLAPS

LEMMA ContentFacts ==
    /\ \A v \in Values, r \in Runs : Person(v) # Brk(r)
    /\ \A r, s \in Runs : Brk(r) = Brk(s) => r = s
    /\ \A r \in Runs : Brk(r) \notin PersonContent
    /\ \A c \in Content : c \notin PersonContent => \E r \in Runs : c = Brk(r)
BY DEF Person, Brk, PersonContent, Content

LEMMA BrkInContent == \A r \in Runs : Brk(r) \in Content
BY DEF Content

LEMMA PersonInContent == \A v \in Values : Person(v) \in PersonContent /\ Person(v) \in Content
BY DEF PersonContent, Content

LEMMA PersonSubset == PersonContent \subseteq Content
BY DEF Content

THEOREM InitInv == Init => Inv
<1> SUFFICES ASSUME Init PROVE Inv
    OBVIOUS
<1>1. TypeOK
  <2>1. disk \in [Files -> Content]
    BY DEF Init, Content
  <2> QED
    BY <2>1 DEF Init, TypeOK, Phases
<1>2. IHolder /\ IJournal /\ IDead /\ IPhase /\ ITodo
    BY DEF Init, IHolder, IJournal, IDead, IPhase, ITodo, Busy
<1>3. IPast
    BY NoRunNotARun DEF Init, IPast
<1>4. IBreak
    BY ContentFacts DEF Init, IBreak
<1>5. IPerson
    BY DEF Init, IPerson
<1> QED
    BY <1>1, <1>2, <1>3, <1>4, <1>5 DEF Inv

THEOREM NextInv == Inv /\ [Next]_vars => Inv'
<1> SUFFICES ASSUME Inv, [Next]_vars PROVE Inv'
    OBVIOUS
<1> USE NoRunNotARun, ContentFacts DEF Inv, TypeOK, IHolder, IJournal, IDead, IPast, IBreak, IPerson, IPhase, ITodo, Busy
<1>1. ASSUME NEW r \in Runs, Acquire(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>1 DEF Acquire, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>1 DEF Acquire
  <2>3. IJournal'
    BY <1>1 DEF Acquire
  <2>4. IDead'
    BY <1>1 DEF Acquire
  <2>5. IPast'
    BY <1>1 DEF Acquire
  <2>6. IBreak'
    BY <1>1 DEF Acquire
  <2>7. IPerson'
    BY <1>1 DEF Acquire
  <2>8. IPhase'
    BY <1>1 DEF Acquire
  <2>9. ITodo'
    BY <1>1 DEF Acquire
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>2. ASSUME NEW r \in Runs, Start(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>2 DEF Start, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>2 DEF Start
  <2>3. IJournal'
    BY <1>2 DEF Start
  <2>4. IDead'
    BY <1>2 DEF Start
  <2>5. IPast'
    BY <1>2 DEF Start
  <2>6. IBreak'
    BY <1>2 DEF Start
  <2>7. IPerson'
    BY <1>2 DEF Start
  <2>8. IPhase'
    BY <1>2 DEF Start
  <2>9. ITodo'
    BY <1>2 DEF Start
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>3. ASSUME NEW r \in Runs, Snapshot(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>3 DEF Snapshot, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>3 DEF Snapshot
  <2>3. IJournal'
    BY <1>3 DEF Snapshot
  <2>4. IDead'
    BY <1>3 DEF Snapshot
  <2>5. IPast'
    BY <1>3 DEF Snapshot
  <2>6. IBreak'
    BY <1>3 DEF Snapshot
  <2>7. IPerson'
    BY <1>3 DEF Snapshot
  <2>8. IPhase'
    BY <1>3 DEF Snapshot
  <2>9. ITodo'
    BY <1>3 DEF Snapshot
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>4. ASSUME NEW r \in Runs, CleanPass(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>4 DEF CleanPass, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>4 DEF CleanPass
  <2>3. IJournal'
    BY <1>4 DEF CleanPass
  <2>4. IDead'
    BY <1>4 DEF CleanPass
  <2>5. IPast'
    BY <1>4 DEF CleanPass
  <2>6. IBreak'
    BY <1>4 DEF CleanPass
  <2>7. IPerson'
    BY <1>4 DEF CleanPass
  <2>8. IPhase'
    BY <1>4 DEF CleanPass
  <2>9. ITodo'
    BY <1>4 DEF CleanPass
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>5. ASSUME NEW r \in Runs, Journal(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>5 DEF Journal, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>5 DEF Journal
  <2>3. IJournal'
    BY <1>5 DEF Journal
  <2>4. IDead'
    BY <1>5 DEF Journal
  <2>5. IPast'
    BY <1>5 DEF Journal
  <2>6. IBreak'
    BY <1>5 DEF Journal
  <2>7. IPerson'
    BY <1>5 DEF Journal
  <2>8. IPhase'
    BY <1>5 DEF Journal
  <2>9. ITodo'
    BY <1>5 DEF Journal
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>6. ASSUME NEW r \in Runs, BreakDone(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>6 DEF BreakDone, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>6 DEF BreakDone
  <2>3. IJournal'
    BY <1>6 DEF BreakDone
  <2>4. IDead'
    BY <1>6 DEF BreakDone
  <2>5. IPast'
    BY <1>6 DEF BreakDone
  <2>6. IBreak'
    BY <1>6 DEF BreakDone
  <2>7. IPerson'
    BY <1>6 DEF BreakDone
  <2>8. IPhase'
    BY <1>6 DEF BreakDone
  <2>9. ITodo'
    BY <1>6 DEF BreakDone
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>7. ASSUME NEW r \in Runs, BrokenPass(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>7 DEF BrokenPass, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>7 DEF BrokenPass
  <2>3. IJournal'
    BY <1>7 DEF BrokenPass
  <2>4. IDead'
    BY <1>7 DEF BrokenPass
  <2>5. IPast'
    BY <1>7 DEF BrokenPass
  <2>6. IBreak'
    BY <1>7 DEF BrokenPass
  <2>7. IPerson'
    BY <1>7 DEF BrokenPass
  <2>8. IPhase'
    BY <1>7 DEF BrokenPass
  <2>9. ITodo'
    BY <1>7 DEF BrokenPass
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>8. ASSUME NEW r \in Runs, Release(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>8 DEF Release, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>8 DEF Release
  <2>3. IJournal'
    BY <1>8 DEF Release
  <2>4. IDead'
    BY <1>8 DEF Release
  <2>5. IPast'
    BY <1>8 DEF Release
  <2>6. IBreak'
    BY <1>8 DEF Release
  <2>7. IPerson'
    BY <1>8 DEF Release
  <2>8. IPhase'
    BY <1>8 DEF Release
  <2>9. ITodo'
    BY <1>8 DEF Release
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>9. ASSUME NEW r \in Runs, Settle(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>9 DEF Settle, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>9 DEF Settle
  <2>3. IJournal'
    BY <1>9 DEF Settle
  <2>4. IDead'
    BY <1>9 DEF Settle
  <2>5. IPast'
    BY <1>9 DEF Settle
  <2>6. IBreak'
    \* Every file is restored: a break of r's still on disk would be in todo[r], which is empty.
    <3>1. r \in live
      BY <1>9 DEF Settle
    <3>2. \A f \in Files : disk[f] # Brk(r)
      BY <1>9, <3>1 DEF Settle
    <3> QED
      BY <1>9, <3>2 DEF Settle
  <2>7. IPerson'
    BY <1>9 DEF Settle
  <2>8. IPhase'
    BY <1>9 DEF Settle
  <2>9. ITodo'
    BY <1>9 DEF Settle
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>10. ASSUME NEW r \in Runs, Kill(r) PROVE Inv'
  <2>1. TypeOK'
    BY <1>10 DEF Kill, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>10 DEF Kill
  <2>3. IJournal'
    BY <1>10 DEF Kill
  <2>4. IDead'
    BY <1>10 DEF Kill
  <2>5. IPast'
    BY <1>10 DEF Kill
  <2>6. IBreak'
    BY <1>10 DEF Kill
  <2>7. IPerson'
    BY <1>10 DEF Kill
  <2>8. IPhase'
    BY <1>10 DEF Kill
  <2>9. ITodo'
    BY <1>10 DEF Kill
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>11. ASSUME NEW r \in Runs, NEW f \in Files, Break(r, f) PROVE Inv'
  <2>1. TypeOK'
    <3>1. disk' \in [Files -> Content]
      <4>1. CASE disk[f] = snap[r][f]
        BY <1>11, <4>1, BrkInContent DEF Break
      <4>2. CASE disk[f] # snap[r][f]
        BY <1>11, <4>2 DEF Break
      <4> QED BY <4>1, <4>2
    <3>2. todo' \in [Runs -> SUBSET Files] /\ pc' \in [Runs -> Phases]
      <4>1. CASE disk[f] = snap[r][f]
        BY <1>11, <4>1 DEF Break
      <4>2. CASE disk[f] # snap[r][f]
        <5>1. pc' = [pc EXCEPT ![r] = "restore"] /\ todo' = [todo EXCEPT ![r] = tgt[r]]
          BY <1>11, <4>2 DEF Break
        <5>2. "restore" \in Phases /\ tgt[r] \in SUBSET Files /\ pc \in [Runs -> Phases] /\ todo \in [Runs -> SUBSET Files]
          BY DEF Phases
        <5> QED BY <5>1, <5>2
      <4> QED BY <4>1, <4>2
    <3> QED
      BY <1>11, <3>1, <3>2 DEF Break
  <2>2. IHolder'
    BY <1>11 DEF Break
  <2>3. IJournal'
    BY <1>11 DEF Break
  <2>4. IDead'
    BY <1>11 DEF Break
  <2>5. IPast'
    BY <1>11 DEF Break
  <2>6. IBreak'
    BY <1>11 DEF Break
  <2>7. IPerson'
    BY <1>11 DEF Break
  <2>8. IPhase'
    BY <1>11 DEF Break
  <2>9. ITodo'
    BY <1>11 DEF Break
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>12. ASSUME NEW r \in Runs, NEW f \in Files, Restore(r, f) PROVE Inv'
  <2>1. TypeOK'
    <3>1. disk' \in [Files -> Content]
      <4>1. CASE disk[f] = Brk(r)
        <5>1. snap[r][f] \in Content
          OBVIOUS
        <5> QED BY <1>12, <4>1, <5>1 DEF Restore
      <4>2. CASE disk[f] # Brk(r)
        BY <1>12, <4>2 DEF Restore
      <4> QED BY <4>1, <4>2
    <3>2. todo' \in [Runs -> SUBSET Files]
      BY <1>12 DEF Restore
    <3> QED
      BY <1>12, <3>1, <3>2 DEF Restore
  <2>2. IHolder'
    BY <1>12 DEF Restore
  <2>3. IJournal'
    BY <1>12 DEF Restore
  <2>4. IDead'
    BY <1>12 DEF Restore
  <2>5. IPast'
    BY <1>12 DEF Restore
  <2>6. IBreak'
    BY <1>12 DEF Restore
  <2>7. IPerson'
    BY <1>12 DEF Restore
  <2>8. IPhase'
    BY <1>12 DEF Restore
  <2>9. ITodo'
    BY <1>12 DEF Restore
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>13. ASSUME NEW r \in Runs, NEW x \in Runs, RecoverDone(r, x) PROVE Inv'
  <2>1. TypeOK'
    BY <1>13 DEF RecoverDone, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>13 DEF RecoverDone
  <2>3. IJournal'
    BY <1>13 DEF RecoverDone
  <2>4. IDead'
    BY <1>13 DEF RecoverDone
  <2>5. IPast'
    BY <1>13 DEF RecoverDone
  <2>6. IBreak'
    BY <1>13 DEF RecoverDone
  <2>7. IPerson'
    BY <1>13 DEF RecoverDone
  <2>8. IPhase'
    BY <1>13 DEF RecoverDone
  <2>9. ITodo'
    BY <1>13 DEF RecoverDone
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>14. ASSUME NEW r \in Runs, NEW x \in Runs, NEW f \in Files, RecoverFile(r, x, f) PROVE Inv'
  <2>1. TypeOK'
    BY <1>14 DEF RecoverFile, PersonContent, Content, Phases
  <2>2. IHolder'
    BY <1>14 DEF RecoverFile
  <2>3. IJournal'
    BY <1>14 DEF RecoverFile
  <2>4. IDead'
    BY <1>14 DEF RecoverFile
  <2>5. IPast'
    BY <1>14 DEF RecoverFile
  <2>6. IBreak'
    BY <1>14 DEF RecoverFile
  <2>7. IPerson'
    BY <1>14 DEF RecoverFile
  <2>8. IPhase'
    BY <1>14 DEF RecoverFile
  <2>9. ITodo'
    BY <1>14 DEF RecoverFile
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv
<1>15. ASSUME NEW f \in Files, NEW v \in Values, Edit(f, v) PROVE Inv'
  <2>1. TypeOK'
    <3>1. Person(v) \in PersonContent /\ Person(v) \in Content
      BY PersonInContent
    <3>2. disk' \in [Files -> Content] /\ truth' \in [Files -> PersonContent]
      BY <1>15, <3>1 DEF Edit
    <3> QED
      BY <1>15, <3>2 DEF Edit
  <2>2. IHolder'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>3. IJournal'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>4. IDead'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>5. IPast'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>6. IBreak'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>7. IPerson'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>8. IPhase'
    BY <1>15 DEF Edit, PersonContent, Content
  <2>9. ITodo'
    BY <1>15 DEF Edit, PersonContent, Content
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9 DEF Inv

<1>16. CASE UNCHANGED vars
    BY <1>16 DEF vars
<1> QED
    BY <1>1, <1>2, <1>3, <1>4, <1>5, <1>6, <1>7, <1>8, <1>9, <1>10, <1>11, <1>12, <1>13, <1>14, <1>15, <1>16 DEF Next

THEOREM InvAlways == Spec => []Inv
<1>1. Init => Inv
    BY InitInv
<1>2. Inv /\ [Next]_vars => Inv'
    BY NextInv
<1> QED
    BY <1>1, <1>2, PTL DEF Spec

LEMMA InvNoLostContent == Inv => NoLostContent
<1> SUFFICES ASSUME Inv, \A x \in Runs : jrnl[x] # "breaking" PROVE disk = truth
    BY DEF NoLostContent
<1>1. \A f \in Files : disk[f] = truth[f]
  <2> TAKE f \in Files
  <2>1. disk[f] \in PersonContent
    BY ContentFacts DEF Inv, TypeOK, IBreak
  <2> QED
    BY <2>1 DEF Inv, IPerson
<1> QED
    BY <1>1 DEF Inv, TypeOK

LEMMA InvRecoverable == Inv => Recoverable
<1> SUFFICES ASSUME Inv, NEW f \in Files, disk[f] # truth[f]
             PROVE \E x \in Runs : disk[f] = Brk(x) /\ jrnl[x] = "breaking" /\ snap[x][f] = truth[f]
    BY DEF Recoverable
<1>1. disk[f] \notin PersonContent
    BY DEF Inv, IPerson
<1>2. PICK x \in Runs : disk[f] = Brk(x)
    BY <1>1, ContentFacts DEF Inv, TypeOK
<1> QED
    BY <1>2 DEF Inv, IBreak

LEMMA InvSafeStep ==
    Inv /\ [Next]_vars =>
        [\A r, x \in Runs, f \in Files :
            (Restore(r, f) \/ RecoverFile(r, x, f)) /\ disk'[f] # disk[f] => disk'[f] = truth[f]]_vars
<1> SUFFICES ASSUME Inv, NEW r \in Runs, NEW x \in Runs, NEW f \in Files,
                    Restore(r, f) \/ RecoverFile(r, x, f), disk'[f] # disk[f]
             PROVE disk'[f] = truth[f]
    OBVIOUS
<1>1. CASE Restore(r, f)
  <2>1. disk[f] = Brk(r) /\ disk'[f] = snap[r][f]
    BY <1>1 DEF Restore, Inv, TypeOK
  <2> QED
    BY <2>1 DEF Inv, IBreak
<1>2. CASE RecoverFile(r, x, f)
  <2>1. disk[f] = Brk(x) /\ disk'[f] = snap[x][f]
    BY <1>2 DEF RecoverFile, Inv, TypeOK
  <2> QED
    BY <2>1 DEF Inv, IBreak
<1> QED
    BY <1>1, <1>2

THEOREM Safety == Spec => []NoLostContent /\ []Recoverable /\ SafeRestore
<1>1. Spec => []NoLostContent
    BY InvAlways, InvNoLostContent, PTL
<1>2. Spec => []Recoverable
    BY InvAlways, InvRecoverable, PTL
<1>3. Spec => SafeRestore
    BY InvAlways, InvSafeStep, PTL DEF Spec, SafeRestore
<1> QED
    BY <1>1, <1>2, <1>3

=============================================================================
