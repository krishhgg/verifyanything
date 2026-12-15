# Property tests and reference vectors

Tests check the examples someone picked. A leap-year function can pass `2024`, `2023`, and `2000` and still say 1900 was a leap year. A property test states a rule and checks it against thousands of generated inputs, then shrinks any failure to the smallest input that breaks it. It is still a sample, just a much bigger one.

## Pick the targets

Start from the plan's property evidence (parsers, encoders, math, dates, money, physics, validators). A good target has a rule you can state in one sentence. Strong rules, best first:

1. **Agreement with an oracle the agent did not write.** The standard library (`calendar.isleap`), a reference implementation, a slower but obviously correct version, a published spec table.
2. **Round trips.** `decode(encode(x)) == x`, `parse(format(d)) == d`.
3. **Invariants.** Sorting twice equals sorting once; a balance never goes negative; output length is bounded; a function is monotonic in an input.
4. **Metamorphic relations.** Scaling every price by 2 doubles the total; adding an unrelated item does not change the others.

Writing the rule by reading the implementation proves nothing: it only checks the code agrees with itself.

When a bug needs several calls in a row, as in a cache, a queue, a store, a session, or an undo stack, test sequences of operations against a model instead (`va plan` flags these stateful hotspots automatically). See [Sequences of operations](#sequences-of-operations).

## Libraries

| Language | Library | Shape |
| --- | --- | --- |
| TypeScript / JavaScript | fast-check | `fc.assert(fc.property(fc.integer({ min: 1, max: 9999 }), (y) => isLeapYear(y) === refIsLeap(y)))` |
| Python | Hypothesis | `@given(st.integers(1, 9999))` then `assert is_leap_year(y) == calendar.isleap(y)` |
| Rust | proptest | `proptest! { #[test] fn leap(y in 1u32..10000) { prop_assert_eq!(is_leap(y), reference(y)); } }` |
| Go | rapid | `rapid.Check(t, func(t *rapid.T) { y := rapid.IntRange(1, 9999).Draw(t, "y"); ... })` |
| Java | jqwik | `@Property boolean leap(@ForAll @IntRange(min = 1, max = 9999) int y)` |
| Kotlin | Kotest | `checkAll(Arb.int(1..9999)) { y -> ... }` |
| Swift | Swift Testing with generated arguments | `@Test(arguments: SeededGenerator(seed: 7).years(count: 5000))` |
| Elixir | StreamData | `check all y <- integer(1..9999) do ... end` |

## Run it well

- Fix the seed in CI, or print it, so a failure reproduces. Raise the run count for the target (fast-check `numRuns`, Hypothesis `max_examples`) until the run takes a few seconds. If an unseeded property passes sporadically, measure it with `va run --check <id> --repeat 5` and stabilize or fix the bug.
- Check that the generator reaches the case the property exists for. A property passes when the bad input never comes up. Label what each run covered and read the shares: `fc.statistics(arbitrary, (value) => label, { numRuns: 10000 })` in fast-check, or `event("label")` inside the test and `pytest --hypothesis-show-statistics` in Hypothesis. If that case comes up in fewer than about 1 run in 100, a few hundred runs can miss it. Narrow the generator until it comes up often: fewer distinct values, longer sequences, more weight on the operation that matters.
- When a property fails, copy the shrunk counterexample into an ordinary example test so it stays covered even if the generator changes.
- Register each property file: `va checks add leap-property --lane property --covers 'src/date/**' --proves "isLeapYear agrees with the calendar module for years 1 to 9999" --sync -- npm test -- leap.property`. Add the same command to the gate.
- Prove it can fail with a realistic bug: `va can-fail --check leap-property --edit src/date/leap.ts --find "year % 100 === 0" --replace "false" --describe "the century rule is removed" --expect "Property failed"`. fast-check reports a failing property as `Property failed after <n> tests`; Hypothesis as `Falsifying example`.

## Sequences of operations

Some bugs need several calls in a row: a cache that serves a stale value after an eviction, a queue that loses an item across a restart, a store that returns an old value after compaction. One generated input per call cannot reach them. A stateful property test generates whole sequences of operations, runs each step on the real code and on a model, and compares the two after every step. When it fails, it shrinks the sequence to the shortest one that still breaks.

1. **Write a model much simpler than the code,** in the same language, next to the test: a map for a key-value store, an array for a queue, a counter for a rate limiter. A model as complicated as the code can share its bugs.
2. **List every operation the test may run.** Include the public calls, the work the code does on its own (flush, compaction, expiry, retry, reconnect), and the failures production sees (a write that errors, a crash and restart). Background work leaves the model unchanged; running it checks that it does not corrupt the real state. A test with no failure operation cannot find a failure bug.
3. **Draw keys and IDs from a small set,** such as three fixed strings. Random strings almost never repeat, so operations would rarely touch the same key.
4. **Compare after every step,** not only when the sequence happens to read: every key the model holds reads back the same value from the real code.
5. **Give an operation a precondition** when it only makes sense in some states (pop needs a non-empty queue), so the generator skips it there instead of failing.
6. **Model a crash as one more operation.** It drops what the code has not made durable, then restarts and recovers. After recovery, everything the code reported as durable must still read back. If the code decides what reaches disk (flush the cache or not), let the generator make that choice too.

fast-check, with `fc.commands` and `fc.modelRun`:

```ts
import assert from "node:assert";
import fc from "fast-check";
import { Store } from "../src/store";

type Model = Map<string, string>;

function same(model: Model, real: Store) {
  for (const [key, value] of model) assert.strictEqual(real.get(key), value, `get(${key})`);
}

class Put implements fc.Command<Model, Store> {
  constructor(readonly key: string, readonly value: string) {}
  check() { return true; }
  run(model: Model, real: Store) { real.put(this.key, this.value); model.set(this.key, this.value); same(model, real); }
  toString() { return `put(${this.key}, ${JSON.stringify(this.value)})`; }
}
class Flush implements fc.Command<Model, Store> {
  check() { return true; }
  run(model: Model, real: Store) { real.flush(); same(model, real); }
  toString() { return "flush()"; }
}
class Compact implements fc.Command<Model, Store> {
  check(model: Readonly<Model>) { return model.size > 0; }
  run(model: Model, real: Store) { real.compact(); same(model, real); } // the model does not change
  toString() { return "compact()"; }
}

const key = fc.constantFrom("a", "b", "c");
fc.assert(
  fc.property(
    fc.commands(
      [fc.tuple(key, fc.string()).map(([k, v]) => new Put(k, v)), fc.constant(new Flush()), fc.constant(new Compact())],
      { maxCommands: 50, size: "max" },
    ),
    (cmds) => fc.modelRun(() => ({ model: new Map(), real: new Store() }), cmds),
  ),
  { numRuns: 500 },
);
```

`size: "max"` matters. fast-check keeps sequences short by default, whatever `maxCommands` says. On a small store with a planted compaction bug, a version of this test that compared only on read operations, at the default size, caught the bug under 1 of 20 seeds at 500 runs each. Comparing after every step, or setting `size: "max"`, caught it under all 20. For async code use `fc.asyncModelRun`, and `fc.scheduledModelRun` with `fc.scheduler()` to try the different orders in which promises resolve.

Hypothesis, with a `RuleBasedStateMachine`:

```python
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, precondition, rule

from store import Store

KEYS = st.sampled_from(["a", "b", "c"])


class StoreModel(RuleBasedStateMachine):
    def __init__(self):
        super().__init__()
        self.real = Store()
        self.model = {}

    @rule(key=KEYS, value=st.text())
    def put(self, key, value):
        self.real.put(key, value)
        self.model[key] = value

    @rule()
    def flush(self):
        self.real.flush()

    @precondition(lambda self: self.model)
    @rule()
    def compact(self):
        self.real.compact()  # the model does not change

    @invariant()
    def reads_match_the_model(self):
        for key, value in self.model.items():
            assert self.real.get(key) == value


TestStoreModel = StoreModel.TestCase
```

On the same planted bug, Hypothesis shrinks the failure to five steps: `put(key='a', value='0')`, `flush()`, `put(key='a', value='')`, `flush()`, `compact()`. Copy that sequence into an ordinary test.

Register the test like any property, and prove it with a break in the background work, not only in the public calls: `va can-fail --check store-model --edit src/store.ts --find "for (const seg of this.segments)" --replace "for (const seg of [...this.segments].reverse())" --expect "AssertionError.*get\\(" --describe "compaction lets an older value win"`.

## Reference vectors

When the right answer lives outside the code (game physics, money rounding, date and time zone rules, a file format), keep that answer outside the agent's reach:

1. Write `docs/reference/<area>.md` with each rule or constant, the value, and a link to the source (spec, documentation, data-mined table, upstream implementation).
2. Save test vectors from that source (`test/vectors/<area>.json`): inputs and expected outputs, with the source cited per vector.
3. Unit tests match the vectors to a stated tolerance, for example five or six decimal places for floating-point physics.
4. Register the vector suite as `--lane reference` and prove it with a planted wrong constant.

The agent writes the code. It does not decide what the right knockback, rounding, or date is.
