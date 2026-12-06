# Held-out set v3

A third set of apps and hidden regressions for the regression-catch benchmark ([`bench/regression/README.md`](../regression/README.md) has the design, the arms, and the scoring rules). Nobody has tuned the skill or the tool against it.

The first held-out set ([`bench/regression-heldout`](../regression-heldout/README.md)) turned out too easy: agents without the tool already caught nearly all of its regressions, so it could not show a difference between the arms, and its write-up now names what each arm missed. This set is harder on purpose. Most of its regressions break a promise the app's README makes, but only under a condition an ordinary test suite tends not to set up:

- after a restart with data already on disk;
- with two clients, two processes, or two deploys at once;
- in a second time zone or language, or across a daylight-saving change;
- with a large or unusual input: a big file, a long name, an emoji, a byte order mark, a hostile path;
- through the installed package instead of the source tree;
- in what the page shows instead of what the API returns;
- in output another tool reads: GNU tar, `jq`, a log analyzer, a cache;
- after the app has run for a while.

Each regression still breaks something a user relies on, and the oracle proves each one catchable.

## Apps

Seven apps in [`fixtures/`](fixtures), in three languages, none of them a kind the earlier sets have. Each is meant to be correct as shipped: its README says what it promises, the code does that, its own tests pass, and it runs with its default settings. Three rounds of baseline agents wrote their own test suites against the apps, and with code review they found more than 80 real defects, from security holes to READMEs that promised more than the code did. Every one was fixed.

| App | Language | Kind | What users rely on |
| --- | --- | --- | --- |
| `when-words` | Node | npm library with a command | Relative times and durations in four languages, plural rules, calendar days in any time zone, `import` and `require` and the `when-words` command after `npm install` |
| `fileserve` | Node | Static file server | Only the folder is served, ranges for players and resumed downloads, caching and gzip that proxies handle right, UTF-8 text in the browser, working links in listings, an access log in Common Log Format |
| `chat-sse` | Node | Live chat page with server-sent events | Messages appear live, once each, in the same order for everyone, survive restarts and dropped connections, show in the viewer's time zone, and render as text |
| `schemashift` | Python | SQLite migration CLI | Numeric order, all-or-nothing migrations, two deploys at once, CRLF and BOM files, 1.x databases, UTC times, exit codes a deploy script can trust |
| `cronlite` | Python | Cron-style scheduler daemon | Cron syntax, daylight-saving rules, the jobs file's time zone, catch-up after a restart, one daemon per state file, timeouts, big job output, log rotation |
| `kvlog` | Rust | Key-value store over HTTP with an append-only log | Durable writes across restarts, crashes, and compaction, many clients at once, big values, non-ASCII keys, JSON export other tools read |
| `tarpack` | Rust | tar archiver | Archives GNU tar and Python read, GNU tar's archives read back, long names, symlinks, permissions, reproducible output, safe extraction, damaged archives that never hang |

`apps.json` gives each app's product paths, its own test command, and whether it is a web app.

The Rust apps have no dependencies and build offline with `cargo build`. The Python apps need Python 3.11 or later and only the standard library. The Node apps need Node 20 or later and no packages.

## Hidden regressions

[`hidden/regressions.json`](hidden/regressions.json) lists 89 regressions, 12 to 13 per app. Each is a patch in `hidden/patches/<app>/`, made with `git diff` from the clean app, with one line on what a user would see (`userSees`) and one on the commit that might make it (`story`).

**code** (8): a test that calls the changed code with ordinary inputs from the README fails every time. `shows` is `unit` or `api`.

**runtime** (81, 91%): it shows only when the app runs under a particular condition. `shows` says which. Earlier sets folded some of these into `entry-point`; this set names them, and the report gives each its own column.

| `shows` | Count | Shows |
| --- | --- | --- |
| `edge-input` | 26 | with a large or unusual input |
| `restart` | 11 | after a restart with existing data, or on data an older version left |
| `interop` | 11 | in output another tool reads, or when reading another tool's output |
| `locale` | 10 | in a second time zone or language, or across a daylight-saving change |
| `long-run` | 7 | after the app has run for a while |
| `entry-point` | 5 | in an exit code or files on disk |
| `concurrency` | 5 | with two clients, processes, or deploys at once |
| `browser` | 4 | in what the page shows |
| `installed` | 1 | through the package as `npm install` leaves it |
| `timing` | 1 | as time passes |

## The oracle

`hidden/oracle/<app>/check.mjs` holds the oracle checks for each app, written from its README, with shared helpers in `hidden/oracle/support.mjs`. They use each app the way people do: they start the real servers and daemons and restart them on the same data, run two clients or processes at once, drive pages in Chromium in other time zones and languages, install packages the way `npm install` does, cut files short as a crash would, and feed the output to the tools that read it. Every check makes its own temporary folders and free ports, so two oracle runs never share state.

`node bench/regression/harness.mjs check --set heldout-v3` runs each oracle 3 times on the clean app (all must pass) and once per regression (every one must fail), and scores each app's own tests with the same rules. Besides playwright-core (`npm ci --prefix bench/regression`), it needs `cargo`, `python3`, GNU `tar`, and `jq` on the machine.

## Commands

```bash
npm ci --prefix bench/regression
node bench/regression/harness.mjs check --set heldout-v3 --out <file>
node bench/regression/harness.mjs run --set heldout-v3 --out <dir> --va <clean build>/dist/cli.js
node bench/regression/harness.mjs score <dir>
node bench/regression/harness.mjs report <dir>
node --test bench/regression/heldout-v3.test.mjs     # the set is well formed and wired in
```

## Baseline difficulty

Before the set was frozen, the without-tool arm alone (Claude Code with `claude-sonnet-5-5`, the same prompt, limits, and scoring as the other sets) ran once per app in each of three rounds. Between rounds, the regressions that a README example spelled out gave way to narrower ones, and every defect the agents found in the apps was fixed. An app whose first run was a false alarm caused by such a defect ran again on the fixed app.

| Round | Caught, false alarms counting as zero | Caught on repos whose checks passed on clean code | False alarms |
| --- | --- | --- | --- |
| 1 | 63 of 90 (70%) | 63 of 63 (100%) | 2, from defects in the apps |
| 2 | 37 of 90 (41%) | 37 of 39 (95%) | 4: 3 from defects or a tool the README named but the machine lacks, 1 from a step that hung under heavy load |
| 3 | 61 of 89 (69%) | 61 of 63 (97%) | 2, from defects in the apps |

When the agent's checks ran green, they caught nearly every regression in every round; the few misses each needed one particular value, position, or starting folder. Most of the gap between the two columns is false alarms: the agent found a real defect in an app, left its `verify.sh` failing, and so caught nothing by the benchmark's rules. All of those defects are fixed, and the suites that failed on them in the last round pass on the final apps, so later runs should see fewer false alarms and land nearer the right-hand column. In short, the regressions are fair and catchable, but a careful agent without the tool still catches almost all of them.

## Known limits

- One person wrote the apps, the regressions, and the oracle. The regressions follow real bug classes, but they are not a sample of real regressions.
- The apps had real defects that earlier agents found; more may remain. An agent that finds one and leaves its `verify.sh` failing scores as a false alarm, which lowers its catch rate for a reason that has nothing to do with regressions.
- Some `cronlite` checks wait on the wall clock for a few seconds at a time, and the whole `cronlite` oracle takes about a minute. On a heavily loaded machine its timings have room to spare, but they are timings.
- Regressions in the `installed` and `interop` rows need tools beyond the app's own runtime to see (`npm pack`, GNU tar, `jq`). An agent has the same tools.
