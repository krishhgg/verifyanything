# Mutation testing

A mutation run plants hundreds of small breaks in one source file, runs the tests against each, and lists the breaks no test caught. This page records the runs on this repo: each file's score before and after, every surviving mutant sorted into a group with the reason, and the tests written for the gaps. The method is [skill/verify-anything/references/mutation.md](../skill/verify-anything/references/mutation.md).

The score is not a gate. No CI job reads it, and a PR is never held back because of it.

## Run it

StrykerJS runs the vitest suite against each mutant of one file. [`stryker.config.mjs`](../stryker.config.mjs) holds the settings: two workers, and per-test coverage, so each mutant runs only the tests that reached its code in the first, unmutated run.

```bash
npm run mutate -- --mutate src/core/glob.ts
```

The run prints every survivor and writes `reports/mutation/mutation.html` and `mutation.json`. To rerun a file after adding tests, pass `--incremental` with a file per source file. Stryker then reruns only the mutants whose code or covering tests changed:

```bash
npm run mutate -- --mutate src/core/glob.ts --incremental --incrementalFile reports/incremental/glob.json
```

Run one file at a time. The first, unmutated run of a file takes 6 to 7 minutes on its own, because most test files import that file through `checks.ts` or `cli.ts`.

## What Stryker cannot see

Stryker turns a mutant on inside the test process. Many tests here run the built CLI, `dist/cli.js`, in a child process, and a mutant never reaches that process. So a mutant that only a CLI test would catch still shows as survived.

So every gap below was checked against the whole unit suite before a test was written. One gap mutant from each function went into one patch, applied with `va can-fail --patch`, with `npx vitest run --exclude 'test/mutation/**'` as the command. That suite builds `dist/` first, so the CLI tests run the mutated code. A `never-fails` verdict there means no test in the repo catches them. Mutants that only change how long matching takes were checked the same way against the test that times them.

A combined patch holds one mutant per function because two mutants in the same function can combine into a break that neither makes alone. The first combined run for `glob.ts` failed for that reason.

Each gap test was then proved with its mutant as the break, through `va can-fail --check <id> --edit <file> --find <original> --replace <mutant> --expect '<the failing test>'`. A mutant that does not type-check is rewritten as the closest edit that does, since the check builds `dist/` with `tsc` first.

## Results

| File | Mutants | Baseline score | Survivors sorted | Gaps closed | Final score | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| src/core/glob.ts | 425 | 88.00% | 52 | 35 | 96.00% | [test/mutation/glob.test.ts](../test/mutation/glob.test.ts) |

Survivors include the mutants no test reached ("no coverage"). The score counts a timed-out mutant as killed: most are a loop that no longer ends. The property tests draw new inputs on every run, so a mutant only they catch can be killed in one run and survive the next. The final run is the one after the gap tests landed.

## src/core/glob.ts

Baseline: 425 mutants, 344 killed, 30 timed out, 48 survived, 3 not covered. The run took 30 minutes.

Final: 376 killed, 32 timed out, 17 survived. The 17 are the equivalent, not-worth-a-test, and caught-elsewhere mutants below.

### Gaps

Each has a test in [test/mutation/glob.test.ts](../test/mutation/glob.test.ts), check `mutation-glob`.

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| 75, 76, 77, 79, 80, 81, 83, 84 | `splitGlobList` stops treating `!` or `^` as the start of a negated class | A comma inside a `[...]` class belongs to its glob, and after `!` or `^` the class's first character is part of it, even `]`. `a[!],b],c` is two globs. |
| 85, 91, 96, 98 | `splitGlobList` ends a class after its first character | `x/[a,b]y,z` is two globs: `x/[a,b]y` and `z`. |
| 116, 117, 120, 121, 122, 123, 128 | `bracesClosed` calls a closed `{` unclosed | The warning for a cover that matches no file says "Its { has no closing }" only when one is unclosed, including after a closed one. |
| 132, 151 | A glob of exactly 4096 characters is refused | 4096 characters is the longest glob va matches. |
| 150, 154 | The matcher accepts a glob over 4096 characters | A `--keep` glob reaches the matcher without the registry's check, so the matcher refuses it and names its length. |
| 158, 159, 160 | The too-many-patterns error loses the glob's name | The matcher's error names the glob. |
| 193, 196, 198, 199, 202, 203 | The expanded-length limit is off by one, or adds where it should subtract | Braces that expand to exactly 65,536 characters are accepted, and one more character is refused. |
| 142, 144 | `shortGlob` adds `...` to a glob of 60 characters or fewer | A glob is cut only when it is longer than 60 characters. |
| 387 | The folders between two `**` are joined with text between them | `**/a/b/**` matches `x/a/b/y.ts`. The property test in `test/properties/glob.test.ts` killed this mutant in the first run and missed it in the second: it draws new inputs each run, and only some reach two folders between two `**`. |

### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| 2, 24, 55, 90 | A loop bound `<` becomes `<=`. The extra pass reads past the end of the string, gets `undefined`, and no branch fires. |
| 289, 292 | A segment of only stars builds `[^/]*` with a lookahead in place of `[^/]+`. The two differ only on an empty path segment, as in `a//b` or a path ending in `/`. Every caller passes paths from git, which never has one. |
| 362, 364 | `**/**` is no longer folded into one `**`. The second `**` matches nothing more. |
| 368 | A `**` followed by an empty segment is dropped. That happens only for a pattern ending in `**/` after its braces expand, such as `**/{,a}`, and then both versions match only paths ending in `/`, which git never reports. |
| 422, 427, 429 | `matchesAny` compiles the patterns again instead of using its cache. The answer is the same; only the time grows. |

### Not worth a test

| Mutants | Why |
| --- | --- |
| 138, 157 | `e instanceof TooManyPatterns` becomes `true`. `expandBraces` throws nothing else once `globProblem` has checked the length, so the other branch cannot run. |
| 426 | `matchesAny` stops recompiling when a cached list changed length. The comment above the cache says a list must not change after matching, and no caller changes one. |

### Caught by a test Stryker cannot see

| Mutants | Test |
| --- | --- |
| 373, 375 | The segments between two `**` are no longer placed atomically, so the regex backtracks. Matching gives the same answer but takes minutes on a crafted glob. `test/glob-bounded.test.ts` runs the build in a child process with a time limit, and `va can-fail --edit src/core/glob.ts ... -- npx vitest run test/glob-bounded.test.ts` returns `can-fail` for both. |
