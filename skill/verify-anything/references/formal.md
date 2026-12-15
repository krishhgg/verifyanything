# Formal verification

A test checks the cases someone thought to write. Formal verification checks every case in a stated scope: every order of steps in a model, every input up to a bound, or every input. This reference follows pstack's `/create-formal-verification-skill`. If that skill or `/statechart` is installed, use them; this is the same method.

## Choose the target from the code

A good target is a promise the code makes, where a break harms users and tests rarely reach the breaking case. Start from the plan's formal evidence (locks, retries, queues, leases, state machines, money, crash recovery, privileged system calls). Choose the strongest such target, not the easiest to verify. If the person named an area or a bug, start there.

Write two plain sentences before any tool: the property, and the harm when it breaks. For example: "The Mac never stays awake after a session ends. A laptop that never sleeps in a closed bag overheats and drains."

## Let the question pick the tool

| Question | Tool |
| --- | --- |
| Can events happen in a bad order? Retries, crashes, timers, concurrent workers, recovery jobs. | TLA+ with the TLC model checker over a small model of the design. The default in any language. Quint is the same semantics with friendlier syntax. |
| Does this Rust code behave for every input up to a bound (overflow, panics, unsafe memory, assertions)? | Kani (`#[kani::proof]`) on the real code. `loom` for concurrent Rust tests under every allowed interleaving. |
| Must this Rust code satisfy a specification for every input, without a bound? | Verus (`verus! { ... }`) on the real code. |
| Does this C code stay memory safe? | CBMC. |
| Does this Python function meet its contract for all inputs? | CrossHair on the real code. |
| Must a claim hold at every size, where a bound is not enough? | A proof in Lean 4 (or Dafny). The checker decides whether each step is valid, so you trust the checker, not the agent. |
| None of the above runs on this language | Say so, and test the real code with generated inputs (property tests) rather than a hand-written model of a function. |

Prefer a tool the repo's developers can install and run. Tell the person why you chose it. `va doctor` shows what is installed; `va formal` runs TLC with Java 11+ or falls back to Docker automatically, downloading and SHA-256-verifying a pinned `tla2tools.jar`.

## Keep the model true to the code

- Every variable and action in the model points at code a reviewer can open (`file:function`). Use this repo's names.
- What the code does atomically is one step in the model, and nothing more. Splitting or merging steps changes which orderings exist.
- Model the failures that happen in production: process crash at any point, timer firing late, message lost or duplicated, network dropping. Leaving one out can hide the bug. A model without a crash step cannot find a crash bug.
- A crash can land between any two writes. If the code writes a temp file and then renames it, the model has a crash step between the two, and recovery starts from what the crash left: durable state kept, memory lost. If the code chooses what reaches disk (flush or not), the crash step chooses too.

## A TLA+ starting point

A session that disables sleep, a timer, a crash, and a recovery job that should restore sleep once the session ends:

```tla
---- MODULE Session ----
EXTENDS Naturals
CONSTANTS MaxMinutes

VARIABLES sleepDisabled, active, minutesLeft, appUp, onHotspot

vars == <<sleepDisabled, active, minutesLeft, appUp, onHotspot>>

Init == /\ sleepDisabled = FALSE /\ active = FALSE /\ minutesLeft = 0
        /\ appUp = TRUE /\ onHotspot = FALSE

Start == /\ appUp /\ ~active
         /\ active' = TRUE /\ sleepDisabled' = TRUE /\ minutesLeft' = MaxMinutes
         /\ UNCHANGED <<appUp, onHotspot>>

Tick == /\ active /\ minutesLeft > 0
        /\ minutesLeft' = minutesLeft - 1
        /\ UNCHANGED <<sleepDisabled, active, appUp, onHotspot>>

WifiDrops == /\ ~onHotspot /\ onHotspot' = TRUE
             /\ UNCHANGED <<sleepDisabled, active, minutesLeft, appUp>>

End == /\ appUp /\ active /\ minutesLeft = 0
       /\ active' = FALSE /\ sleepDisabled' = FALSE
       /\ UNCHANGED <<minutesLeft, appUp, onHotspot>>

Crash == /\ appUp /\ appUp' = FALSE
         /\ UNCHANGED <<sleepDisabled, active, minutesLeft, onHotspot>>

\* The recovery job restores sleep once the session should have ended.
Recover == /\ ~appUp /\ sleepDisabled /\ minutesLeft = 0
           /\ sleepDisabled' = FALSE /\ active' = FALSE
           /\ UNCHANGED <<minutesLeft, appUp, onHotspot>>

Next == Start \/ Tick \/ WifiDrops \/ End \/ Crash \/ Recover

Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(End) /\ WF_vars(Recover)

\* Law 1: while a session runs with time left, sleep stays disabled.
AwakeDuringSession == (active /\ minutesLeft > 0) => sleepDisabled

\* Law 2: once time runs out, sleep is eventually restored.
EventuallySleeps == [](minutesLeft = 0 /\ sleepDisabled => <>~sleepDisabled)

\* Seeded-bug variant: recovery skips laptops on a hotspot (breaks EventuallySleeps).
RecoverBug == /\ ~appUp /\ sleepDisabled /\ minutesLeft = 0 /\ ~onHotspot
              /\ sleepDisabled' = FALSE /\ active' = FALSE
              /\ UNCHANGED <<minutesLeft, appUp, onHotspot>>

NextBug == Start \/ Tick \/ WifiDrops \/ End \/ Crash \/ RecoverBug

SpecBug == Init /\ [][NextBug]_vars /\ WF_vars(Tick) /\ WF_vars(End) /\ WF_vars(RecoverBug)
====
```

`Session.cfg`:

```
SPECIFICATION Spec
CONSTANT MaxMinutes = 2
INVARIANT AwakeDuringSession
PROPERTY EventuallySleeps
\* A crashed app with sleep restored has nothing left to do. That is an end state, not a bug.
CHECK_DEADLOCK FALSE
```

Run it interactively with `va formal`, which discovers `.cfg` files (default `specs/`), maps `<Module>.*.cfg` to `<Module>.tla`, picks Java 11+ or Docker (`--runner auto|java|docker`), verifies the pinned `tla2tools.jar` checksum (`--no-download` disables download), and checks seeded-bug configs too:

```bash
va formal specs/                    # or: va formal Session.cfg --workers auto --timeout 600
```

To verify a seeded-bug config in the same `va formal` run, name it `<Module>.<variant>.cfg` (here `Session.bug.cfg`, so `va formal` pairs it with `Session.tla`) and add a header comment stating the expected TLC outcome — `\* expect: violation <InvariantName>` for an invariant or action property, `\* expect: violation temporal` for a `PROPERTY` temporal violation, `\* expect: deadlock` for deadlock, or `\* expect: pass` when passing:

```
\* expect: violation temporal
SPECIFICATION SpecBug
CONSTANT MaxMinutes = 2
INVARIANT AwakeDuringSession
PROPERTY EventuallySleeps
CHECK_DEADLOCK FALSE
```

`va formal` fails if a seeded-bug config passes or fails with a different outcome. Use `va formal` for interactive runs; in `verify.sh` and registered formal checks, always call a repo-owned TLC command (such as `./scripts/tlc.sh` or `java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC ...`), never `va formal`, so CI and fresh clones need no `va`:

```bash
java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC -workers auto -config Session.cfg Session.tla
```

TLC prints the number of distinct states and either `Model checking completed. No error has been found.` or the exact trace of states that breaks a law. Tell a trace back as numbered steps in the code's words ("1. A two-minute session starts and disables sleep. 2. The Wi-Fi drops and the app joins the hotspot. ..."). If `/statechart` is installed, use it to read results; it reports each violation as the shortest path in plain words.

## Choose the bounds

TLC visits every reachable state, but only of the model at the sizes the config sets: how many workers, retries, messages, items, or minutes. Those sizes are the bounds. Small bounds are worth checking, because most bugs show up at small sizes. Daniel Jackson's small scope hypothesis "asserts that most bugs can be demonstrated with small counterexamples." But a bound below what a bug needs hides that bug every time, and the run still prints `No error has been found.`

1. **Start at the smallest bounds where every bug the property guards against can happen.**
   - A race needs two of whatever races: two workers, two requests, two tabs. With one worker, TLC cannot find it.
   - A duplicate needs a second attempt: at least two tries, and a message that can arrive twice.
   - Lost data across a crash needs a crash that can happen between any two steps, and at least two writes.
   - A full queue or an overflow needs the limit to be reachable. Shrink the limit in the model (a queue of capacity 2) instead of cutting the run short.
2. **Bound the data, not the number of steps.** TLC explores every reachable state, so it finds long traces on its own: Amazon's DynamoDB bug needed 35 steps. A `CONSTRAINT` that caps steps or time cuts off every bug that needs more. If you need one to stop a counter that grows forever, set it well above the longest trace you expect, and say so.
3. **Raise the bounds** until one run takes about as long as the team will wait on every relevant change, often a minute or two. Keep those, and record the number of distinct states TLC reports at them.
4. **Prove each planted break fails at the bounds you keep,** not only at larger ones. A break your configured bounds cannot reach is a break your check does not catch.
5. **Write the bounds down where the result is read:** in the config, in the check's `--bounds` flag (`va checks add ... --lane formal --bounds "MaxMinutes=2, 2 workers"`, which `va report` prints next to the check's result), in `--proves`, and in the hand-off.

An example. Workers claim a job by reading "is it free?" and then writing "mine" in a second step. With `Workers = {w1}`, TLC finds no error in 3 states. With `Workers = {w1, w2}`, it reports a 4-step trace in which both workers own the job. With two workers and a `CONSTRAINT` of at most 2 steps, TLC again finds no error. (TLC still checks the invariant on states one step past the cap, so a cap of 3 does catch this 4-step bug.) Both passes are true statements about a model too small to hold the bug.

For code-level checkers, the bound is the loop unwinding count. Kani adds an unwinding assertion to each loop and fails when the bound is too low. Raise `#[kani::unwind(n)]` until that failure goes away. Never turn the assertions off to get a pass.

A bounded pass proves that no behavior within these bounds breaks the property. It says nothing about three workers if you checked two. To claim more, give the reason the larger case behaves the same (for example, workers share no state except the lock, and every pair was checked), or say you do not know.

## Able to fail

A check that you have never seen fail proves nothing. For each property, break the model the way the property guards against and confirm TLC reports it:

- Add a guard that skips recovery on the hotspot (`/\ ~onHotspot` in `Recover`): law 2 must fail with a trace that ends with sleep disabled forever.
- Remove the `Crash` action: the planted hotspot bug goes undetected, which shows why the crash step must stay.

Then drop the break and confirm the check passes again. You can keep seeded-bug `<Module>.<variant>.cfg` files with `\* expect: violation <InvariantName|temporal>` so `va formal` checks them interactively, and run `va can-fail --check <id> --edit <spec> --find ... --replace ... --expect "<Invariant or Temporal properties were violated>"` to record the fail-first proof in `.verify/checks.json`.

## Findings stay findings

When the current code breaks the property, report it with the counterexample in the code's terms. Do not weaken the property or the model to make it pass, and do not change product code unless the person asks. Before reporting, replay the trace against the real code step by step. If a step cannot happen in the code, the model is wrong: fix the model and say what was wrong. Once the replay is a test that fails on the real code, register it with `reproduces` and prove it with a candidate fix (see "Found defects become repro checks" in SKILL.md), so the finding stays proven until someone fixes it.

## Check the model against the code

A pass is evidence about the model. Of their own TLA+ models, Amazon's engineers wrote: "How do we know that the executable code correctly implements the verified design? The answer is we do not know." Three checks move the evidence onto the code, cheapest first:

1. **Replay every counterexample** against the real code, one step per action (above).
2. **Break the real code,** not only the model, and confirm the check catches it ([Prove it before you hand off](#prove-it-before-you-hand-off)).
3. **Check real runs against the model (trace validation).** Run the code, log each action it takes, and have TLC check that the spec can produce exactly that run. A model that passes its own invariants can still fail here, when the code does something the model never allows. Do this when the code runs a protocol you can log: workers, retries, leases, replication, crash recovery.

For trace validation:

- Log one line per model action, at the point where the action takes effect (after the write, under the same lock), with the new value of every model variable. Logging every variable means each line allows at most one next state, so a mismatch is exact.
- Every kind of line must map to an action in the spec. If the code logs something the spec has no action for, such as a claim that finds the job already taken, either the log is too broad or the model is missing an action. Fix whichever is wrong, and say which.
- Have the test harness write the log as TLA+ values in a generated module, as below. (The trace specs in [tlaplus/Examples](https://github.com/tlaplus/Examples/tree/master/specifications/ewd998) read newline-delimited JSON with the CommunityModules `Json` module instead, and accept partial logs through a `POSTCONDITION`, which TLC 1.7.4 does not support.)
- Get logs from the runs that matter: existing integration tests, a soak run, and runs where the harness kills the process at random points and restarts it. A log with no crash says nothing about the crash and recovery actions.

A trace spec for a model `Claim` with one variable `owner` and one action `Claim(w)`:

```tla
---- MODULE ClaimTrace ----
EXTENDS Claim, ClaimLog, Naturals, Sequences
VARIABLE i                      \* the next log line to match

TraceInit == Init /\ i = 1

\* Each step is the logged action, and it reaches the logged state.
Step == /\ i <= Len(TraceLog)
        /\ Claim(TraceLog[i].worker)
        /\ owner' = TraceLog[i].owner
        /\ i' = i + 1

\* Once every line matched, stutter so TLC does not report a deadlock.
Done == i > Len(TraceLog) /\ UNCHANGED <<vars, i>>

TraceSpec == TraceInit /\ [][Step \/ Done]_<<vars, i>>
====
```

`ClaimLog.tla`, written by the harness from one run:

```tla
---- MODULE ClaimLog ----
TraceLog == << [worker |-> "w1", owner |-> {"w1"}],
               [worker |-> "w2", owner |-> {"w1", "w2"}] >>
====
```

`ClaimTrace.cfg` is `SPECIFICATION TraceSpec`, the same `CONSTANT` lines as the model's config, and `CHECK_DEADLOCK TRUE`. TLC exits 0 with `No error has been found.` when the spec can produce every line. It reports `Deadlock reached.` when it cannot, and the last state it prints has `i` set to the first log line the spec cannot produce. In this example, the model says a claim is one atomic step, and it passes its invariant that at most one worker owns the job. The real code reads, awaits, then writes, so two concurrent claims both succeed, and trace validation stops at line 2. The model did not describe the code.

Register the harness and the TLC run as one command, and prove it with a break in the code, not the log: `va can-fail --check claim-trace --edit src/claim.ts --find "if (db.owner.size === 0) take(worker);" --replace "const free = db.owner.size === 0; await tick(); if (free) take(worker);" --expect "Deadlock reached" --describe "a claim reads, yields, then writes"`.

When the model is far more abstract than the code, so the code has nothing to log that matches the model's variables, generate tests from the model instead. MongoDB found trace checking "impractical for testing that the Server conformed to a highly abstract specification", while generating tests from a model was "highly successful" for its Realm Sync product. `tlc2.TLC -dump dot,actionlabels states.dot ...` writes the state graph; turn each path through it into a test that drives the code through the same actions and checks the state after each one.

## Honest scope

State what is verified, under which bounds (`MaxMinutes = 2`, three workers, queue length 4; see [Choose the bounds](#choose-the-bounds)) and assumptions (the OS honors the power assertion), and what is left out. A pass covers the model or the bound, never the whole system. Finding bugs with formal tools clearly works; proving the shipped code correct is a bigger claim that needs a faithful translation from code to model.

## Leave a project-local skill

Write `.agents/skills/verify-<area>-formal/SKILL.md` with frontmatter naming the area and when to use it. From the skill alone, the next agent must be able to:

- tell whether a change touches the verified code (list the covered files and functions);
- run the check with one command and a pinned tool version, fast enough to run on every relevant change;
- tell a real bug from a modeling error (replay the trace against the code);
- update the model when a change is intended, and move the sync commit forward only after confirming the model describes the code at the new commit.

Register it so drift tracking and report bounds work: `va checks add session-tla --lane formal --bounds "MaxMinutes=2, 1 app, crash + failover" --covers 'Sources/App/Core/Session*.swift,Sources/App/System/Recovery*.swift' --skill .agents/skills/verify-session-formal/SKILL.md --proves "sleep is always restored after a session ends, across crashes and network failover, for sessions up to 2 minutes" --sync -- ./scripts/tlc.sh Session`.

## Prove it before you hand off

Follow the generated skill once as the next agent would, on a scratch change that breaks the property in the real code (not only in the model). The check must catch it. Then drop the change and confirm the check is back to passing, or failing only on findings you will report.

## Hand off

Tell the person what you verified, which tool and why, the bounds, what the check found in plain words, how to run it, and what it does not cover. After merges or refactors that did not rerun it, the maintenance pass brings it back in line ([maintain.md](maintain.md)).
