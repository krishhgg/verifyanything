# Formal verification

A test checks the cases someone thought to write. Formal verification checks every case in a stated scope: every order of steps in a model, every input up to a bound, or every input. This reference follows pstack's `/create-formal-verification-skill`. If that skill or `/statechart` is installed, use them; this is the same method.

## Choose the target from the code

A good target is a promise the code makes, where a break harms users and tests rarely reach the breaking case. Start from the plan's formal evidence (locks, retries, queues, leases, state machines, money, crash recovery, privileged system calls). Choose the strongest such target, not the easiest to verify. If the person named an area or a bug, start there.

Write two plain sentences before any tool: the property, and the harm when it breaks. For example: "The Mac never stays awake after a session ends. A laptop that never sleeps in a closed bag overheats and drains."

## Let the question pick the tool

| Question | Tool |
| --- | --- |
| Can events happen in a bad order? Retries, crashes, timers, concurrent workers, recovery jobs. | TLA+ with the TLC model checker over a small model of the design. The default in any language. Quint is the same semantics with friendlier syntax. |
| Does this Rust code behave for every input up to a bound (overflow, panics, unsafe memory, assertions)? | Kani on the real code. `loom` for concurrent Rust tests under every allowed interleaving. |
| Does this C code stay memory safe? | CBMC. |
| Does this Python function meet its contract for all inputs? | CrossHair on the real code. |
| Must a claim hold at every size, where a bound is not enough? | A proof in Lean 4 (or Dafny). The checker decides whether each step is valid, so you trust the checker, not the agent. |
| None of the above runs on this language | Say so, and test the real code with generated inputs (property tests) rather than a hand-written model of a function. |

Prefer a tool the repo's developers can install and run. Tell the person why you chose it. `va doctor` shows what is installed; TLC needs Java 11+ and `tla2tools.jar`.

## Keep the model true to the code

- Every variable and action in the model points at code a reviewer can open (`file:function`). Use this repo's names.
- What the code does atomically is one step in the model, and nothing more. Splitting or merging steps changes which orderings exist.
- Model the failures that happen in production: process crash at any point, timer firing late, message lost or duplicated, network dropping. Leaving one out can hide the bug. A model without a crash step cannot find a crash bug.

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

Run it:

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
5. **Write the bounds down where the result is read:** in the config, in the check's `--proves` text ("for two workers and three retries"), and in the hand-off.

An example. Workers claim a job by reading "is it free?" and then writing "mine" in a second step. With `Workers = {w1}`, TLC finds no error in 3 states. With `Workers = {w1, w2}`, it reports a 4-step trace in which both workers own the job. With two workers and a `CONSTRAINT` of at most 2 steps, TLC again finds no error. (TLC still checks the invariant on states one step past the cap, so a cap of 3 does catch this 4-step bug.) Both passes are true statements about a model too small to hold the bug.

For code-level checkers, the bound is the loop unwinding count. Kani adds an unwinding assertion to each loop and fails when the bound is too low. Raise `#[kani::unwind(n)]` until that failure goes away. Never turn the assertions off to get a pass.

A bounded pass proves that no behavior within these bounds breaks the property. It says nothing about three workers if you checked two. To claim more, give the reason the larger case behaves the same (for example, workers share no state except the lock, and every pair was checked), or say you do not know.

## Able to fail

A check that you have never seen fail proves nothing. For each property, break the model the way the property guards against and confirm TLC reports it:

- Add a guard that skips recovery on the hotspot (`/\ ~onHotspot` in `Recover`): law 2 must fail with a trace that ends with sleep disabled forever.
- Remove the `Crash` action: the planted hotspot bug goes undetected, which shows why the crash step must stay.

Then drop the break and confirm the check passes again. When the check is registered, `va can-fail --check <id> --edit <spec> --find ... --replace ...` records this proof.

## Findings stay findings

When the current code breaks the property, report it with the counterexample in the code's terms. Do not weaken the property or the model to make it pass, and do not change product code unless the person asks. Before reporting, replay the trace against the real code step by step. If a step cannot happen in the code, the model is wrong: fix the model and say what was wrong.

## Honest scope

State what is verified, under which bounds (`MaxMinutes = 2`, three workers, queue length 4; see [Choose the bounds](#choose-the-bounds)) and assumptions (the OS honors the power assertion), and what is left out. A pass covers the model or the bound, never the whole system. Finding bugs with formal tools clearly works; proving the shipped code correct is a bigger claim that needs a faithful translation from code to model.

## Leave a project-local skill

Write `.agents/skills/verify-<area>-formal/SKILL.md` with frontmatter naming the area and when to use it. From the skill alone, the next agent must be able to:

- tell whether a change touches the verified code (list the covered files and functions);
- run the check with one command and a pinned tool version, fast enough to run on every relevant change;
- tell a real bug from a modeling error (replay the trace against the code);
- update the model when a change is intended, and move the sync commit forward only after confirming the model describes the code at the new commit.

Register it so drift tracking works: `va checks add session-tla --lane formal --covers 'Sources/App/Core/Session*.swift,Sources/App/System/Recovery*.swift' --skill .agents/skills/verify-session-formal/SKILL.md --proves "sleep is always restored after a session ends, across crashes and network failover, for sessions up to 2 minutes" --sync -- ./scripts/tlc.sh Session`.

## Prove it before you hand off

Follow the generated skill once as the next agent would, on a scratch change that breaks the property in the real code (not only in the model). The check must catch it. Then drop the change and confirm the check is back to passing, or failing only on findings you will report.

## Hand off

Tell the person what you verified, which tool and why, the bounds, what the check found in plain words, how to run it, and what it does not cover. After merges or refactors that did not rerun it, the maintenance pass brings it back in line ([maintain.md](maintain.md)).
