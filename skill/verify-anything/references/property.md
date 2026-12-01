# Property tests and reference vectors

Tests check the examples someone picked. A leap-year function can pass `2024`, `2023`, and `2000` and still say 1900 was a leap year. A property test states a rule and checks it against thousands of generated inputs, then shrinks any failure to the smallest input that breaks it. It is still a sample, just a much bigger one.

## Pick the targets

Start from the plan's property evidence (parsers, encoders, math, dates, money, physics, validators). A good target has a rule you can state in one sentence. Strong rules, best first:

1. **Agreement with an oracle the agent did not write.** The standard library (`calendar.isleap`), a reference implementation, a slower but obviously correct version, a published spec table.
2. **Round trips.** `decode(encode(x)) == x`, `parse(format(d)) == d`.
3. **Invariants.** Sorting twice equals sorting once; a balance never goes negative; output length is bounded; a function is monotonic in an input.
4. **Metamorphic relations.** Scaling every price by 2 doubles the total; adding an unrelated item does not change the others.

Writing the rule by reading the implementation proves nothing: it only checks the code agrees with itself.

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

- Fix the seed in CI, or print it, so a failure reproduces. Raise the run count for the target (fast-check `numRuns`, Hypothesis `max_examples`) until the run takes a few seconds.
- When a property fails, copy the shrunk counterexample into an ordinary example test so it stays covered even if the generator changes.
- Register each property file: `va checks add leap-property --lane property --covers 'src/date/**' --proves "isLeapYear agrees with the calendar module for years 1 to 9999" --sync -- npm test -- leap.property`.
- Prove it can fail with a realistic bug: `va can-fail --check leap-property --edit src/date/leap.ts --find "year % 100 === 0" --replace "false" --describe "the century rule is removed"`.

## Reference vectors

When the right answer lives outside the code (game physics, money rounding, date and time zone rules, a file format), keep that answer outside the agent's reach:

1. Write `docs/reference/<area>.md` with each rule or constant, the value, and a link to the source (spec, documentation, data-mined table, upstream implementation).
2. Save test vectors from that source (`test/vectors/<area>.json`): inputs and expected outputs, with the source cited per vector.
3. Unit tests match the vectors to a stated tolerance, for example five or six decimal places for floating-point physics.
4. Register the vector suite as `--lane reference` and prove it with a planted wrong constant.

The agent writes the code. It does not decide what the right knockback, rounding, or date is.
