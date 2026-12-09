# Mutation testing

A mutation run plants hundreds of small breaks in one source file, runs the tests against each, and lists the breaks no test caught. This page records the runs on this repo: each file's score before and after, every surviving mutant sorted into a group with the reason, and the tests written for the gaps. The method is [skill/verify-anything/references/mutation.md](../skill/verify-anything/references/mutation.md).

The score is not a gate. No CI job reads it, and a PR is never held back because of it.

Where things stand: glob.ts, report.ts, publish.ts, jsonEdit.ts, and determinism.ts have a baseline, every survivor sorted, a test for each gap, and a final score. checks.ts has the same for its baseline, but main added code to it meanwhile, and 79 survivors in that code are not sorted yet. clients.ts has a partial baseline and its 904 survivors are not sorted yet. evidence.ts and canFail.ts were not run: nearly every test reaches them, so each surviving mutant reruns minutes of tests, far past the 90-minute limit for one run.

## Run it

StrykerJS runs the vitest suite against each mutant of one file. [`stryker.config.mjs`](../stryker.config.mjs) holds the settings: two workers, per-test coverage, so each mutant runs only the tests that reached its code in the first, unmutated run, and vitest's forks pool, as `npm test` uses. Stryker's default is worker threads, where a test that sets `process.env.HOME` does not change what `os.homedir()` returns, so the setup tests failed before any mutant ran.

```bash
npm run mutate -- --mutate src/core/glob.ts
```

The run prints every survivor and writes `reports/mutation/mutation.html` and `mutation.json`. To rerun a file after adding tests, pass `--incremental` with a file per source file. Stryker then reruns only the mutants whose code or covering tests changed:

```bash
npm run mutate -- --mutate src/core/glob.ts --incremental --incrementalFile reports/incremental/glob.json
```

Run one file at a time. The first, unmutated run of a file takes from under a minute (jsonEdit.ts) to 12 minutes (canFail.ts), depending on how many test files import it, directly or through `checks.ts` or `cli.ts`. A run stopped by its time limit saves a partial incremental report, and the next run with the same `--incrementalFile` picks up from it.

## What Stryker cannot see

Stryker turns a mutant on inside the test process. Many tests here run the built CLI, `dist/cli.js`, in a child process, and a mutant never reaches that process. So a mutant that only a CLI test would catch still shows as survived.

So every gap below was checked against the whole unit suite before a test was written. One gap mutant from each function went into one patch, applied with `va can-fail --patch`, with `npx vitest run --exclude 'test/mutation/**'` as the command. That suite builds `dist/` first, so the CLI tests run the mutated code. A `never-fails` verdict there means no test in the repo catches them. For jsonEdit.ts, determinism.ts, and publish.ts the command ran the e2e suite too. Mutants that only change how long matching takes were checked the same way against the test that times them.

A combined patch holds one mutant per function because two mutants in the same function can combine into a break that neither makes alone. The first combined run for `glob.ts` failed for that reason.

Each gap test was then proved with its mutant as the break, through `va can-fail --check <id> --edit <file> --find <original> --replace <mutant> --expect '<the failing test>'`. A mutant that does not type-check is rewritten as the closest edit that does, since the check builds `dist/` with `tsc` first.

## Results

| File | Mutants | Baseline score | Survivors sorted | Gaps closed | Final score | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| src/core/glob.ts | 425 | 88.00% | 52 | 35 | 96.00% | [test/mutation/glob.test.ts](../test/mutation/glob.test.ts) |
| src/core/checks.ts | 1218, then 1479 | 76.85% | 285 | 167 | 88.39% of 1395 run (see below) | [test/mutation/checks.test.ts](../test/mutation/checks.test.ts), [test/mutation/drift.test.ts](../test/mutation/drift.test.ts) |
| src/core/report.ts | 715 | 88.53% | 82 | 69 | 98.18% | [test/mutation/report.test.ts](../test/mutation/report.test.ts) |
| src/core/publish.ts | 517 | 85.88% | 73 | 39 | 93.42% | [test/mutation/publish.test.ts](../test/mutation/publish.test.ts) |
| src/core/evidence.ts | 872 | not run | | | | Skipped: see below |
| src/setup/jsonEdit.ts | 448 | 78.57% | 96 | 66 | 93.30% | [test/mutation/jsonEdit.test.ts](../test/mutation/jsonEdit.test.ts) |
| src/core/determinism.ts | 404 | 83.91% | 65 | 43 | 94.55% | [test/mutation/determinism.test.ts](../test/mutation/determinism.test.ts) |
| src/setup/clients.ts | 3321 | 68.75% of 2893 run | 904, not sorted | | | Partial: see below |
| src/core/canFail.ts | 2927 | not run | | | | Skipped: see below |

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

## src/core/checks.ts

One run of the whole file was on course to take about 93 minutes, past the 90-minute limit, so the file ran in three line ranges, each its own run:

- Lines 1 to 370: the registry, covers, `upsertCheck`, and proofs. 478 mutants.
- Lines 371 to 433: `runAndRecord` and `runChecksTogether`. 49 mutants.
- Lines 434 to 840: affected checks, drift, verify skills and feature maps, and the covered-content hashes. 691 mutants, 82 minutes.

Mutant numbers without a letter come from the runs over lines 1 to 433 and 1 to 370, which number mutants the same way. Numbers with B or C come from the runs over lines 371 to 433 and 434 to 840.

The mutants in lines 285 to 433 are slow: `recordFailFirst`, `scratchCopyWarning`, and `runAndRecord` sit under every can-fail and run test, so a surviving mutant there runs about 160 tests, most of which start git and child processes. The first run over lines 1 to 433 was stopped after 66 minutes with 117 mutants left. Stryker saves a partial incremental report when it is stopped, so the next runs reused the 410 results it had. The run over lines 371 to 433 ran after the first tests in `test/mutation/checks.test.ts` were written. 14 of its mutants, 517 and 540 to 552, were not covered in the first run and were killed by those tests.

Baseline over the whole file: 1218 mutants, 936 killed or timed out, 76.85%. 282 survived or were not covered.

Final: while the tests were written, main changed `checks.ts` by 240 lines, so the rebased file has 1479 mutants. Two incremental runs over the whole file each hit the 90-minute cap. Together they give a result for 1395 mutants: 1233 killed or timed out, 88 survived, 74 not covered, 88.39% of those run. 84 mutants have no result. The 162 survivors:

- 79 are in code main added after the baseline: `proofOnCovers` from #204 (55 of them, not covered in-process, since only CLI tests change covers after a proof), new field checks in `checkedEntry`, and a few lines in drift. They are not sorted here.
- 77 are the equivalent, not-worth-a-test, and caught-elsewhere mutants below.
- 4 are gaps whose tests changed after the last run: C159 and C174 (see the 434 to 840 section), and 539 and 541, where an update with no description or `proves` drops the old one. can-fail shows each new test failing on its mutant; Stryker has not rerun them.
- 1 (548) is equivalent: `upsertCheck` keeps a field set to `undefined`, and saving drops it.
- 1 (626) is the temp-roots `try` block, mutant 411 above.

The full-suite checks for these gaps failed twice on two timing tests, `takes linear time` in `test/secrets.test.ts` and `test/properties/report.test.ts`. They failed on the restored code too, while the machine's load average was over 25, and no test that reaches `checks.ts` failed. The gaps are counted as gaps on that reading.

### Lines 1 to 370

Baseline: 478 mutants, 351 killed, 16 timed out, 78 survived, 33 not covered (76.78%).

#### Gaps

Each has a test in [test/mutation/checks.test.ts](../test/mutation/checks.test.ts), check `mutation-checks`.

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| 12, 13, 16 | A timeout of 0 seconds is accepted, or one of 1 second or of the longest allowed is refused | A timeout is a whole number of seconds from 1 to 2,147,483. The CLI checks its own `--timeout` flag, so only the core held this rule, and only one value above the limit was tested. |
| 40, 41, 45 | A checks.json with no `checks` list crashes with a TypeError or an empty message | It names the file and says how to put back the committed copy. |
| 63 | A check id that is a number passes as an id | A check with no string id is named as having no id. |
| 96, 101 | Covers that are an object get the fix for a string | Covers that are neither a list nor a string get "Write it as a list of globs". |
| 135 | checks.json is saved without a final line break | The file ends with a line break, as any editor leaves it, so a hand edit does not show a change on its last line. |
| 151 | A cover of only spaces is not refused as empty | A blank cover is refused. The CLI trims its globs, but the MCP server passes the list as it comes. |
| 164, 187, 188, 190, 191, 195, 196, 197, 199 | A Windows drive path, or an absolute path outside the repo, is not refused as outside, or the message is lost | `C:/work/other/**`, and `/<top folder>/elsewhere/**` when the repo has no such folder, are paths outside the repo. |
| 169 | `/tmp/repo-x/src/**` counts as inside the repo at `/tmp/repo` | A folder beside the repo whose name starts the same is outside it. |
| 174, 175, 181 | The repo's own absolute path gets the wrong relative glob | `<repo>///src/**` is `src/**`, and `<repo>/` is `**`. |
| 183, 193, 194, 205 | A leading `/` is read as outside the repo when the repo has that folder, or the glob to use keeps a slash or is empty | `/src/**` in a repo with `src/` means `src/**`, and `/` means `**`, as the comment in `checkCovers` says. |
| 185 | The first folder of a cover is read as its first letter | Same test as the line above. |
| 208 | `./././` is not refused as the repo folder | A leading `./` is ignored however often it repeats. |
| 212, 221 | A brace cover is refused when one alternative goes outside the repo or names the repo folder | A cover is refused only when it can never match, so `{src,../other}/**` is accepted. |
| 232 | A warning appears outside git | Outside git, `checkCovers` cannot list the files, so it warns about nothing. |
| 243, 244 | The `[ ]` hint breaks for a cover with a leading `./` | `././pages/[id].vue` gets the same hint as `pages/[id].vue`. |
| 251 | The `[ ]` hint shows for a cover whose text names no file | The hint shows only when the escaped glob matches a file. |
| 263 | The closing explanation shows when no cover is unmatched | No warning at all when every cover matches. |
| 276, 278, 279 | An unknown lane is accepted, or the message is lost | `upsertCheck` refuses a lane va does not know and lists the lanes. The CLI and MCP check lanes too, but the core is where the rule lives. |
| 282, 283, 285 | A command of only spaces is accepted | A check needs a command. |
| 287, 288 | An expect that is not a regular expression is stored | It is refused when the check is registered, not when can-fail first reads it. |
| 290, 396, 398 | An update with no covers gets a warning, or the warning lines run together | The warning is one line per cover and a closing explanation, and an update that passes no covers gets none. |
| 296, 298 | A sync commit git cannot resolve is dropped without a word | It is refused by name. |
| 359 | Passing the same expect again drops a proof that ran with its own `--expect` | A proof is dropped only when the command, the repro flag, or the expect changes. |
| 363 | Setting a new expect on a check with no proof crashes | It sets the expect. |
| 400, 401 | `created` is wrong | It is true for a new check and false for an update. The CLI prints "Added" or "Updated" from it. |
| 539, 541 (on the rebased code) | An update with no description or `proves` drops the old one | An update keeps what it does not pass, and replaces what it does. These were killed in the baseline and survived on the rebased code. |
| 421 | `/tmpx/repo` counts as under `/tmp` | The scratch-copy warning goes by whole folders. |
| 429 | `^` and `$` in an expect match only at the ends of the whole output | They match at each line, as grep reads them. can-fail and `va run` both judge output with it. |
| 436, 438 | Removing a check removes every check | `removeCheck` keeps the other checks. The CLI test removes the only check, so it cannot tell. |
| 453, 455 | An unknown check id gives `undefined` or an empty message | `getCheck` names the registry and says to list the checks. |
| 459 | A proof is recorded on the first check, whatever its id | It is recorded on the check named. |

#### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| 84 | `checkTimeoutSeconds(undefined)` returns at once, so calling it always changes nothing. |
| 120 | `saveRegistry` calls `ensureVerifyDir`, and `writeFileAtomic` calls it again. |
| 126, 129, 130, 131, 132 | The sort comparator returns 0 or 1 where it returned 1 or 0. Check ids are unique, and V8's sort only asks whether the result is below 0, so the order is the same. Two checks with one id, which only a hand edit makes, could swap places. |
| 138 | `resolve()` never leaves more than one slash at the end of a path. |
| 182 | The leading slashes are the first run of slashes, so dropping the anchor changes nothing. |
| 286 | `checkRegExp(undefined)` is a valid regular expression. |
| 304 | `reg.checks[-1]` is `undefined`, as the original gives. |
| 318, 324 | For an update with no covers, or a new check, both sides of the comparison agree. |
| 500 | The clean output passed to `loadCrash` is only used to skip lines it already holds; a line of "Stryker was here!" never appears. |

#### Not worth a test

| Mutants | Why |
| --- | --- |
| 139 | Only a repo at the filesystem root has a path ending in `/`. |
| 141, 142, 143, 144, 145 | The case-insensitive path compare runs only on Windows. Neither this machine nor CI runs Windows. On Linux, folding case only changes which of two refusals a cover gets. |
| 163, 189 | The drive-letter pattern loses its `^`. That changes only a cover with a letter, a colon, and a slash in the middle, as in `src/a:/b`. |
| 242 | Same for a `./` in the middle of a cover with a `[ ]` class. |
| 410, 411, 412 | The temp roots lose their own path or their real path. On Linux they are the same; on macOS `/var` is a link, and this run cannot check that. |
| 492, 493 | A repro check whose command could not start. That needs the shell itself to fail to start. |

#### Caught by a test Stryker cannot see

Mutants 34, 373 to 377, 435, 437, and 439 to 445 were each checked with `va can-fail --edit src/core/checks.ts --find <original> --replace <mutant> -- npx vitest run <test>`, and each came back `can-fail`. 433 and 434 empty the whole function, which no longer type-checks, so they were not run separately; the same test fails on every line they remove.

| Mutants | Test |
| --- | --- |
| 34 | `test/registry-load.test.ts` runs `va checks` on invalid JSON and reads "Fix it, or put back the committed copy". |
| 373, 374, 375, 376, 377 | `test/covers-change.test.ts` changes covers after a proof through the CLI. |
| 433, 434, 435, 437, 439 to 445 | `test/cli-args.test.ts` runs `va checks rm` and `va checks rm nope`. |
| 489, 490, 494, 495, 501 | `test/canfail-repro.test.ts` runs a repro check through `va run` that times out, crashes while loading, or fails with output that matches expect. 489, 494, and 495 were found in a full-suite run, 490 and 501 with can-fail on that file. |

### Lines 371 to 433

As run: 49 mutants, 43 killed, 6 survived. Counting the 14 that only the first new tests killed as not covered, the baseline is 29 killed of 49 (59.18%).

#### Gaps

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| B24, B26 | Every run, or every failed run, is judged as a repro run | A regular check that fails, and a repro check that passes, get no "not the bug" note. |
| B28 | A repro run that timed out is said to have run for 600 seconds | The note names the timeout the run had. The CLI test for a repro timeout does not read the number. |
| B34 | Every run records the run it started in | `startedIn` is set only when the run was closed while the check ran. `va run` prints "Run X was closed while this ran" from it. |
| 517 | A run with neither a command nor a check gets an empty error | "Pass a command or a registered check id." |
| 540 to 552 | `runChecksTogether` names the run wrong or gives it the wrong time | The record a waiting can-fail run reads names "2 affected checks" or "1 affected check", and its deadline covers every check's timeout plus 10 seconds each. Past that deadline can-fail calls the run stuck. |

#### Caught by a test Stryker cannot see

| Mutants | Test |
| --- | --- |
| B9 | A check's own timeout is ignored when the run passes none. `test/canfail-repro.test.ts`, "fails va run when it times out". |
| B21 | The running check is registered with no name. `test/canfail-check-overlap.test.ts`, which reads can-fail's waiting message. |

Both were found in a full-suite run with B34, and B34 alone made no test fail.

### Lines 434 to 840

Baseline: 691 mutants, 540 killed, 110 survived, 41 not covered (78.15%). The run took 82 minutes.

Each gap has a test in [test/mutation/drift.test.ts](../test/mutation/drift.test.ts), check `mutation-drift`.

#### Gaps

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| C29 | When nothing can be ruled out, every check is also listed as unaffected | With HEAD at the base, every check runs and none is unaffected. |
| C83 to C103, but not C84 and C101 | `allCurrent` passes a check out of sync, one never proven, or a repo with skill problems | `va drift --strict` passes only when every check is in sync and was seen failing on the current code, and no verify skill has a problem. C88 and C98 were checked against every `--strict` CLI test and got past them; the others were not checked one by one. |
| C133 | Only files that every proven check covers are hashed | Two proven checks on different files are both on the current code. |
| C157, C159, C169, C174 | The dead covers run together, or a check with dead covers lists a commit | Each dead cover is named, and no changed file or commit is listed. |
| C208, C210 | After a squash merge, a change to any file counts as a covered change | A change to a file the check does not cover leaves it in sync. |
| C226, C229 | After a squash merge, the uncommitted reason is empty or lists a commit | The reason says to commit, rerun, and sync, and there are no commits. |
| C227, C239, C240, C243, C293 | Changed files are not capped at 30, not sorted together, or a commit appears | At most 30 changed files, committed and uncommitted in one sorted list. |
| C310, C311, C313 to C317, C320 to C323, C327 | The unreadable-file note names the wrong files, runs them together, misplaces the period, or says "its" for several | Up to five files are named, then "and N more"; a period goes before the note only when the reason has none; several files are "their". |
| C331, C333, C341, C342, C347, C348, C356, C363 | Frontmatter is found anywhere, missed after trailing spaces or at the end of the file, crashes without a name line, takes `nickname:` for `name:`, or misreads a quoted name | The name comes from frontmatter at the top. A quoted name counts, and a quoted blank does not. |
| C367, C376, C378, C379, C385, C392, C393, C398, C402 to C405, C407 | A feature-map link in a form Markdown reads is missed | Labels match with spaces inside the brackets, a definition needs no space after the colon, paths in angle brackets can hold spaces, the first definition of a label wins, and titles can follow two spaces, use single quotes or parentheses, and have a space before the `)`. |
| C419 | Text in brackets that is not a link crashes drift | `- [ ] check the [TODO] list` is left alone. |
| C431, C432, C435 | Links to pictures and web pages count as feature files | Only `.md` links that are not web addresses count. |
| C453, C455, C458 | A skill an e2e check names is skipped, or a skill named by its folder is read as its parent | A skill a check in another lane names, by folder or by SKILL.md, is not held to the e2e sections. One an e2e check names is. |
| C623, C631, C633, C635, C655 | A check with no covers gets a content hash, or every file counts as covered | No covers means no hash and no file list, and only covered files outside `.verify/` are listed. |
| C644 | Changed paths are not sorted | They are sorted. |
| C702, C704 | `va checks sync --ref` with a ref git cannot resolve gives an empty error, or none | It names the ref. No CLI test passes a bad ref. |
| C667, C674, C676, C679 | The content hash takes files in the order git lists them | `worktreeBlobs` lists untracked files after tracked ones. A proof recorded while a covered file was untracked stays on the current code after that file is committed. |

#### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| C108 | Outside git, drift returns before it uses the dirty files. |
| C109, C111, C113, C129, C131, C658, C660 | They change which files get hashed. Each check's hash filters by its own covers again. |
| C212, C219 | The tree at HEAD is read again for each check, or the ref is ignored because the tree is passed in. |
| C228 | `git status` already lists files in sorted order. |
| C296 | `git log <sync>..` ends at HEAD whether or not HEAD is named. |
| C319 | No drift reason without a final period has a period inside it. |
| C345, C349, C359, C360 | The only caller asks whether there is a name at all, and these change only a name's text. |
| C366, C370 | Both sides of the label lookup change the same way. |
| C372, C427 | `.*` already runs to the end of the line. |
| C388 | The text that replaces a definition line has no brackets, so it adds no link. |
| C412 | A full reference `[text][name]` still matches through its second bracket as a shortcut. |
| C446 | Emptying the `catch` block still returns `undefined`. |
| C447 | No real path is `undefined`. |
| C482 | Treating every folder as a symlink resolves it to itself. |
| C507, C579 | `readFileSync` with an empty encoding returns a Buffer, and the regular expressions read it as text. |
| C601, C604, C611, C618 | A cache is skipped or refilled; the answers are the same. |
| C677, C680 to C683 | The comparator changes only for two equal paths, and paths are unique. |
| C705 | An undefined `syncContent` is dropped when the registry is saved. |

#### Not worth a test

| Mutants | Why |
| --- | --- |
| C135, C215, C234, C264 to C270, C607, C608 | They change what happens when git itself fails to list files, read a tree, or diff two commits that both exist. |
| C303 | Unreadable files are listed in order unless a tracked file and an untracked one are both unreadable. |
| C350 | `name:x` with no space. YAML does not read that as a key either. |
| C371, C423, C424, C436 to C439 | Anchors in the link patterns. They change only text with a definition in the middle of a line, angle brackets at one end of a path, or a colon in a path with no scheme. |
| C494 | A file, not a folder, named `verify-*` behind a symlink. |

#### Caught by a test Stryker cannot see

| Mutants | Test |
| --- | --- |
| C82, C84, C101 | `va drift --strict` in `test/drift-squash.test.ts`, `test/registry-order.test.ts`, and the other CLI tests that run it. C84 and C101 were checked with can-fail; C82 empties the whole function, which no longer type-checks. |
| C697, C699 | `test/cli-args.test.ts` runs `va checks sync` for a check that does not exist. C699 was checked with can-fail. C697 drops the check, so it fails there with a TypeError. |

## src/core/report.ts

Baseline: 715 mutants, 629 killed, 4 timed out, 63 survived, 19 not covered (88.53%). The run took 86 minutes.

Final: 699 killed, 3 timed out, 8 survived, 5 not covered (98.18%). The 13 left are the equivalent and not-worth-a-test mutants below. The rerun took 9 minutes on a quieter machine.

Each gap has a test in [test/mutation/report.test.ts](../test/mutation/report.test.ts), check `mutation-report`. Most build entries and a subject by hand and call `renderReport`, so they run in milliseconds.

The run was on report.ts before #260. That PR moved the rule for which code a result counts as recorded on into [src/core/freshness.ts](../src/core/freshness.ts), and changed it: a result is compared by every file git does not ignore, not only the files the check covers. Mutants 143 to 215 below were in `placeOf` and `codeKey`, the code it replaced, so their numbers name the baseline's report.ts, not today's. The gap rows state the rule as it is now, and the same tests hold it through `renderReport`. freshness.ts has had no mutation run of its own.

### Gaps

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| 109, 111, 114 to 118 | Three or four names in a header line read "a and b and c", run together, or repeat a name | "a, b, and c", and "a, b, c, and d", as `listOf`'s comment says. |
| 131, 134, 135 | An older run's report names no commit, or crashes, when the run was closed before closes kept the code | It names the commit, branch, and changes the run started on. |
| 143, 144, 146 | A result is compared by its files when either side has no fingerprint of them | Only when both have one; otherwise by commit and uncommitted changes. |
| 152 to 159 | A result on the same files is called uncommitted, or "here", on the wrong side | With the same files a result is on this code on any commit. It is noted as recorded with uncommitted changes only when the files now differ from what the commit holds. |
| 161 | A change on another commit reads as changed here | It reads as another commit. |
| 171 | A result from before the first commit needs a fingerprint to count as such | Any uncommitted files before the first commit put it there. |
| 190, 191, 192, 194 | A missing fingerprint of uncommitted changes never matches | A result or subject saved before fingerprints existed counts as the same changes. |
| 201 | Before the first commit, nothing is this code | The same uncommitted files are this code. |
| 208 | A result recorded with the same uncommitted changes is not on this code | "uncommitted" is on this code, so its proof line says "passes on this code". |
| 213 | Runs on different uncommitted changes count as repeats of one | Different changes are different code. |
| 350, 351, 353 to 357 | Repeat runs and evidence files from other code are left out of the header, or have no name | They are named, and a file with no label is "(no label)". |
| 418, 420, 425, 431, 432, 434, 435, 445 | A reproduced bug is named by its label, loses its text or where it ran, or the list loses its closing blank line | It is named by its check id, says "Fails on this code" or "Failed on other code", and a blank line ends the list. |
| 476, 478, 483, 494, 499, 526 | A proof line misses a crash, its repeat count, a timeout, which run stopped, or that a regular check failed | Each line from the "Seen failing first" switch, written in full. |
| 688 | A deleted artifact leaves a stray entry | `presentEntries` drops it. |
| 692 to 696, 703 | `reproduces` is stripped from the wrong entries, or an unreadable checks.json crashes the report | Only a check result whose check no longer reproduces a bug loses it; a can-fail entry keeps it; an unreadable registry changes nothing. |
| 709, 713 to 718 | The close line is wrong or empty | It says what close did, and nothing without close. |
| 722, 723, 725, 746 | A note given twice is recorded twice, or two different notes count as one | Notes are compared after their spaces are collapsed, within one call and across calls. |

### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| 137 | `subject.covered[undefined]` is only set by a check named "undefined". |
| 212, 214, 215 | `codeKey` changes the same way for every entry, so the same entries still group together. |
| 365 | Non-note entries in the notes list have no kind, so no section shows them. |
| 568 | Only a nondeterministic verdict carries a divergence. |
| 679 | Emptying the `catch` block leaves `reproducing` undefined, as it was. |
| 699 | A result with no check id finds nothing in the registry either way. |
| 740 | The strings added for other entries start with no note kind, so no note matches them. |

### Not worth a test

| Mutants | Why |
| --- | --- |
| 423, 433, 502, 514 | The `?? ""` fallbacks on lines that only run when `reproduces` or `crash` is set. |

## src/core/evidence.ts

Skipped. Nearly every test reaches this file: the first, unmutated run ran 1132 tests. A mutant no in-process test kills reruns all of them, about 7 minutes, so Stryker put the run at 17 hours, far past the 90-minute limit, and splitting the file by lines would not help. The run was stopped after 223 of its 872 mutants: 210 not covered, 10 killed, 3 survived. Most of the file's behavior is reached through the CLI, which Stryker cannot see. A mutation pass here needs a smaller test set that still reaches this file, chosen by hand.

## src/setup/jsonEdit.ts

Baseline: 448 mutants, 350 killed, 2 timed out, 76 survived, 20 not covered (78.57%). The run took 13 minutes.

Final: 416 killed, 2 timed out, 27 survived, 3 not covered (93.30%). The 30 left are the equivalent and not-worth-a-test mutants below.

Each gap has a test in [test/mutation/jsonEdit.test.ts](../test/mutation/jsonEdit.test.ts), check `mutation-json-edit`. The tests call the exported functions on config text and compare the result byte for byte. One mutant per test was proved with can-fail; the Stryker rerun shows the rest killed.

The full-suite check here ran the e2e suite too, since setup's CLI paths live there. With twelve gap mutants applied at once, the property test in `test/setup-json-text.test.ts` failed after 264 random cases, on an empty servers object holding a comment. Each of the five mutants that touch that path passed the same file three times out of three when applied alone, so the failure came from mutants acting together on a rare input, and they are counted as gaps.

### Gaps

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| 4 | A file of only spaces is not empty | A blank file is read as empty, so setup writes a new config into it. |
| 12, 13 | A parse error names the wrong line | It names the line the error is on. |
| 17, 18, 20, 23, 24 | A file whose root is an array or a string is accepted | It is "not a JSON object". |
| 52, 55, 56 | A servers value that is not an object is accepted | It is refused with that reason. |
| 337, 338, 346, 347, 348, 362, 363, 365, 366, 367, 369, 370, 372, 376, 383, 387, 394, 395, 397, 398, 399 | `setServer`, `updateServer`, or `removeServer` goes on with a file it cannot edit safely: not valid JSON, a key or server given twice, a missing server, or a field given twice | Each refuses with the reason, and the caller writes nothing. The setup tests reach these functions only through `clients.ts`, which checks the file first, so no test called them on such a file. |
| 344 | A new config file ends without a line break | It is two-space JSON ending in a line break. |
| 116, 117, 125, 128 to 130, 136, 195, 198, 200, 203 | A one-line file gets an entry in the wrong style, or opens up | A one-line file stays on one line, compact or spaced as it is. |
| 106 | An empty servers object in a pretty file gets a one-line entry | It opens up, as the comment in `multiline` says. |
| 79, 84 | A file with line breaks but no indentation gets a one-line entry, or the indent comes from the wrong line | Two spaces, from the line the object starts on. The property test in `test/setup-json-text.test.ts` catches 79 on runs whose random layout has no indentation; Stryker's run drew none. |
| 211 | The server goes above a comment in an empty servers object | It goes below the comment. |
| 259, 305 to 309 | Removing the first of several servers on one line breaks the file | Only that server goes. |
| 324 | An empty object later in the file is rewritten from `{ }` to `{}` | Every byte outside the edit stays. |
| 401, 402 | `removeServer` goes on when the server is not there | It returns the file unchanged. |
| 443 to 451 | `hasServers` is wrong | True only for a file with the servers key; false for an empty or broken file. |

### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| 29, 34, 35, 46, 64, 111, 183, 252, 388 | Optional chaining and `?? []` on nodes from a parse with no errors: objects always have children, and properties always have a key and a value. |
| 86 | `[ \t]*` matches at the start of the line either way, possibly empty. |
| 161 | A member's line is never the last line of the file: the closing brace follows. |
| 202, 228 | The indent passed to `render` for a one-line value is not used. |
| 287 | When the removed member is last and had no comma, the member before it always has one. |
| 293 | `collapseEmpty` changes nothing unless the object is empty. |
| 353, 355, 356 | The servers value is either missing or an object here; `findServer` refused anything else. |
| 420, 422, 428, 429 | In `checked`, an unparsable result or a missing key gives a value that still differs from the expected one, or no key named "undefined" exists. |

### Not worth a test

| Mutants | Why |
| --- | --- |
| 76 | Indentation that mixes a space and then a tab. |
| 122 | Arrays inside arrays in a spaced one-line file; setup writes arrays of strings only. |
| 144, 146, 147, 148, 150 | They change what happens only with a comment, or a space, between a member and its comma. |
| 207 | An empty servers object holding more whitespace than one line break and the closing indent: the braces open up the same, keeping the extra blank line. |

## src/core/determinism.ts

Baseline: 404 mutants, 333 killed, 6 timed out, 47 survived, 18 not covered (83.91%). The run took 10 minutes.

Final: 377 killed, 5 timed out, 20 survived, 2 not covered (94.55%). The 22 left are the equivalent and not-worth-a-test mutants below.

Each gap has a test in [test/mutation/determinism.test.ts](../test/mutation/determinism.test.ts), check `mutation-determinism`. One mutant per test was proved with can-fail; the Stryker rerun shows the rest killed. Two tests first missed their mutant: a boundary line one character too short (62), and a written file that did not exist before the first run, so it looked written however its state was read (260). Both were fixed before the rerun.

### Gaps

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| 27, 28, 29, 31, 32 | A long line beside a short one is kept whole, or a line of exactly 160 characters is cut | A differing line over 160 characters is cut, whichever side it is on; one of 160 stays whole. |
| 52, 54, 57, 61, 62, 65 | The `...` marks appear where nothing was left out, or go missing where text was | `...` stands exactly where text before or after the window was left out. |
| 152 | The reason leaves out the column of a cut line | It names the character. |
| 92, 94, 97 to 101, 114, 118, 119, 123 | File names read "a and b and c", or several files are called "it" | "a, b, and c", "they were", "the paths". |
| 253, 254, 255 | A listed path under a file throws instead of counting as missing | It did not exist after any run. |
| 260 | A file the command rewrites never looks changed | Every write changes its change time, so the file is compared. |
| 361 | A file missing in one run shows as an empty line | That run's line says "file … missing". |
| 235, 237 | A run killed by a signal is not named | "was killed by SIGKILL". |
| 299, 305 | An expected exit code of 1.5 is accepted | It must be a whole number. |
| 309, 310, 311, 314, 315, 316, 365 | The record a waiting can-fail run reads has the wrong deadline or name, or the run's output is saved under no name | "va same <name or commands>", a deadline that covers every run's timeout, and output files named for the comparison and the run. |
| 371, 373, 375 | Cut stderr is not named | "stdout and stderr passed the 16 MB limit". |
| 410 | Every result records the run it started in | Only when that run was closed meanwhile. |

### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| 37 to 43 | The bounds in the loop that finds the first differing character: two differing lines always differ at or before the shorter one's end, where the characters stop matching anyway. |
| 72, 73, 77 | No runs gives no divergence either way; comparing run 1 with itself finds nothing; one more step past the end compares two missing lines. |
| 124, 126 | When no file is missing, every listed problem is "unchanged". |
| 181, 387 | A string with no `problem` field in the file list is ignored. |
| 307 | An ignore pattern of "Stryker was here" drops no real output. |
| 356 | A file that changes in any run still differs from its state before the first run. |
| 392 | Renaming a file onto itself does nothing. |

### Not worth a test

| Mutants | Why |
| --- | --- |
| 173 | `judgeRuns` with no runs; `checkDeterminism` always makes at least two. |
| 229, 230, 238 | A run that could not start, or ended with neither an exit code nor a signal. That needs the shell itself to fail. |
| 247 | A stat error other than missing, such as a folder without search permission. |
| 282 | Proving that 1000 runs is allowed means making 1000 runs. The CLI's `--times` check is tested. |

## src/core/publish.ts

Baseline: 517 mutants, 442 killed, 2 timed out, 65 survived, 8 not covered (85.88%). The run took 22 minutes.

Final: 481 killed, 2 timed out, 28 survived, 6 not covered (93.42%). The 34 left are the equivalent, not-worth-a-test, and caught-elsewhere mutants below.

Each gap has a test in [test/mutation/publish.test.ts](../test/mutation/publish.test.ts), check `mutation-publish`. The tests push to a local bare repo through `fakeGitHub`, as the existing publish tests do. One mutant per test was proved with can-fail. Two tests guard rules no mutant survived on, so each was proved with a break chosen by hand: URLs in git's errors not masked, and publish never building on its earlier push.

### Gaps

| Mutants | What the mutant does | The rule the test holds |
| --- | --- | --- |
| 62, 63, 68, 69 | A recorded commit that is not a full commit id is built on | Only a 40 to 64 character hex id counts. |
| 74, 75, 77 | A push to another remote, or to this remote's old URL, is built on | "A push to another remote never counts", as `previousPush`'s comment says, and the URLs must match too. |
| 130, 131 | A single-quoted ssh program path with a space is misread, so plink gets OpenSSH's flag | `'/opt/My Tools/plink.exe'` gets `-batch`. |
| 143, 145, 149, 150, 159 | The variant `auto`, or the names `putty` and `tortoiseplink`, are not read as PuTTY | They get `-batch`, as git picks the variant. |
| 189, 190, 193, 202, 204, 206, 208 | git's error lines are not trimmed, keep hint, remote, or blank lines, or run together | The last three real lines, trimmed and joined by spaces. |
| 209 | Every failed push reads as a sign-in failure | Only sign-in errors get the sign-in advice. |
| 217 | An empty git error says nothing | "no output". |
| 220, 221, 231, 232 | An older artifact named like a secret, or holding an HTTP archive, is pushed | The plan refuses it with attach's reason. |
| 277 | A remote that is not github.com is named by its whole URL | It names the host it points at. |
| 299 | The repositories a remote pushes to run together | They are listed with commas. |
| 314, 316, 317, 319 to 322, 377 | The plan's list of artifacts whose file was deleted is wrong or missing | It lists exactly those. |
| 385, 387 | An unknown run crashes | `No run "nope".` |

### Equivalent

| Mutants | Why no caller can see it |
| --- | --- |
| 18, 125, 459 | A `.+` or `\s*` already reaches the end or the start, and git's lines start with the hash. |
| 54, 91, 94, 116, 119 | git's stdin or stderr setting for a call whose stderr is not read; an empty setting falls back to the default. |
| 56, 120 | An empty `catch` block returns `undefined`, which the caller reads like `false` or no value. |
| 64 | A commit that is not a string never looks like a 40-character hex id. |
| 97 | git prints remote URLs with plain line breaks. |
| 151 | Any name that is not PuTTY's gets OpenSSH's flag, with or without "ssh" as its kind. |
| 195, 196 | The mutated URL pattern still matches the last letters of the scheme, as in `ps://user:token@host`, so the credentials are still masked. |
| 289 | Repository names are compared after the same case change on both sides. |
| 506 | Pushing the commit the branch already has changes nothing. |

### Not worth a test

| Mutants | Why |
| --- | --- |
| 8, 16, 17, 138 | Anchors and the invalid-URL fallback in remote parsing; they change only remotes that are not URLs git accepts, or a program named like `plink.exe.bak`. |
| 134, 135, 409 | Fallbacks for an empty ssh command or a git failure with no message, which git does not produce. |
| 318 | It differs only when a fixed bug's repro result is rewritten and has no label. |
| 397, 399, 400 | The message for a push that runs past 10 minutes. A test would wait 10 minutes. |
| 517, 531, 532 | The final line break of published.json, which stays local, and removing a temp index that git always creates. |

### Caught by a test Stryker cannot see

| Mutants | Test |
| --- | --- |
| 183 | The push timeout becomes 166 ms. It is a constant computed once when the module loads, and Stryker's runner did not load the module again for it. `va can-fail -- npx vitest run test/publish-history.test.ts test/properties/publish.test.ts` rebuilds and returns `can-fail`. |
| 386, 389 | A publish skips the lock, or the busy message is empty. The test in `test/properties/publish.test.ts` that runs two publishes of one run through the CLI catches both; each was checked with can-fail. |

## src/setup/clients.ts

Partial baseline, not sorted. The file has 3321 mutants. The first run hit the 90-minute limit after 2854, and a second run, which reuses those results, was stopped after 40 more, since the rest ran at about five a minute. Of the 2893 with a result: 1956 killed, 33 timed out, 651 survived, 253 not covered, 68.75%. 428 have no result.

The 904 survivors are spread over 79 functions. Sorting them, and writing a test for each gap, is the next piece of work here. Where they are:

| Function | Survived | Not covered |
| --- | --- | --- |
| `tomlStrings` | 21 | 56 |
| `recheck` | 19 | 27 |
| `planSetup` | 40 | 2 |
| `applyActions` | 8 | 32 |
| `tomlRelaunched` | 33 | 3 |
| `planUninstall` | 33 | 2 |
| `scanToml` | 22 | 10 |
| `removeEntry` | 22 | 3 |
| `claudeConfig` | 22 | 2 |
| `runsACheckout` | 21 | 2 |
| `renameIntoPlace` | 3 | 20 |
| `spliceLines` | 22 | 0 |
| `stableNodePath` | 18 | 2 |
| `multilineEnd` | 20 | 0 |
| `copyRemovals` | 18 | 0 |
| `handFoldersToSkill` | 17 | 1 |
| `scanValue` | 17 | 0 |
| `clientStatus` | 16 | 0 |
| `tomlEdited` | 11 | 5 |
| `copyAction` | 11 | 3 |
| 59 other functions | 257 | 83 |

The TOML functions (`tomlStrings`, `scanToml`, `tomlRelaunched`, `tomlEdited`, `spliceLines`, `multilineEnd`) edit Codex's config as text, as jsonEdit.ts does for JSON, and hold about 200 of the survivors. They are the place to start. Many of the not-covered mutants are in paths only the CLI or a real agent reaches (`applyActions`, `renameIntoPlace`, Windows launchers), so check each against the e2e suite before writing a test, as the sections above do.

To continue from the saved results:

```bash
npm run mutate -- --mutate src/setup/clients.ts --incremental --incrementalFile reports/incremental/clients.json
```

The incremental file is not committed (`reports/` is ignored), so a fresh clone starts the run over.

## src/core/canFail.ts

Skipped. The file has 2927 mutants. The first, unmutated run ran 959 tests in 12 minutes, and after 10 more minutes Stryker put the run at 38 hours: every mutant that no in-process test kills reruns the can-fail tests, which build, break, and restore a repo many times over. The run was stopped after 556 mutants: 548 not covered in-process, 1 killed, 7 survived.

can-fail is the part of the tool that edits a person's files, so it has other checks that do not depend on mutation: the TLC models in `specs/can-fail`, the crash-injection and restore tests, and its own `va can-fail` proofs in `.verify/checks.json`. A mutation pass here would need a smaller, faster test set that still reaches the file, chosen by hand, or a much longer budget than one run.
