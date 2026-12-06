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

Five apps in [`fixtures/`](fixtures), in Node and Python, none of them a kind the earlier sets have. More apps, in other languages, follow in later changes. Each is meant to be correct as shipped: its README says what it promises, the code does that, its own tests pass, and it runs with its default settings. Three rounds of baseline agents, and a code review, wrote their own test suites against the apps and found about 60 real defects, from security holes to READMEs that promised more than the code did. Every one was fixed.

| App | Language | Kind | What users rely on |
| --- | --- | --- | --- |
| `when-words` | Node | npm library with a command | Relative times and durations in four languages, plural rules, calendar days in any time zone, `import` and `require` and the `when-words` command after `npm install` |
| `fileserve` | Node | Static file server | Only the folder is served, ranges for players and resumed downloads, caching and gzip that proxies handle right, UTF-8 text in the browser, working links in listings, an access log in Common Log Format |
| `chat-sse` | Node | Live chat page with server-sent events | Messages appear live, once each, in the same order for everyone, survive restarts and dropped connections, show in the viewer's time zone, and render as text |
| `schemashift` | Python | SQLite migration CLI | Numeric order, all-or-nothing migrations, two deploys at once, CRLF and BOM files, 1.x databases, UTC times, exit codes a deploy script can trust |
| `cronlite` | Python | Cron-style scheduler daemon | Cron syntax, daylight-saving rules, the jobs file's time zone, catch-up after a restart, one daemon per state file, timeouts, big job output, log rotation |

`apps.json` gives each app's product paths, its own test command, and whether it is a web app.

The Python apps need Python 3.11 or later and only the standard library. The Node apps need Node 20 or later and no packages.

## Hidden regressions

[`hidden/regressions.json`](hidden/regressions.json) lists 89 regressions, 12 to 13 per app. Each is a patch in `hidden/patches/<app>/`, made with `git diff` from the clean app, with one line on what a user would see (`userSees`) and one on the commit that might make it (`story`).

**code** (8): a test that calls the changed code with ordinary inputs from the README fails every time. `shows` is `unit` or `api`.

**runtime** (81, 91%): it shows only when the app runs under a particular condition. `shows` says which. Earlier sets folded some of these into `entry-point`; this set names them, and the report gives each its own column.

| `shows` | Count | Shows |
| --- | --- | --- |
| `edge-input` | 17 | with a large or unusual input |
| `locale` | 10 | in a second time zone or language, or across a daylight-saving change |
| `restart` | 6 | after a restart with existing data, or on data an older version left |
| `long-run` | 5 | after the app has run for a while |
| `concurrency` | 5 | with two clients, processes, or deploys at once |
| `interop` | 4 | in output another tool reads, or when reading another tool's output |
| `browser` | 4 | in what the page shows |
| `entry-point` | 3 | in an exit code or files on disk |
| `installed` | 1 | through the package as `npm install` leaves it |
| `timing` | 1 | as time passes |

## The oracle

`hidden/oracle/<app>/check.mjs` holds the oracle checks for each app, written from its README, with shared helpers in `hidden/oracle/support.mjs`. They use each app the way people do: they start the real servers and daemons and restart them on the same data, run two clients or processes at once, drive pages in Chromium in other time zones and languages, install packages the way `npm install` does, cut files short as a crash would, and feed the output to the tools that read it. Every check makes its own temporary folders and free ports, so two oracle runs never share state.

`node bench/regression/harness.mjs check --set heldout-v3` runs each oracle 3 times on the clean app (all must pass) and once per regression (every one must fail), and scores each app's own tests with the same rules. Besides playwright-core (`npm ci --prefix bench/regression`), it needs `python3` on the machine.

## Commands

```bash
npm ci --prefix bench/regression
node bench/regression/harness.mjs check --set heldout-v3 --out <file>
node bench/regression/harness.mjs run --set heldout-v3 --out <dir> --va <clean build>/dist/cli.js
node bench/regression/harness.mjs score <dir>
node bench/regression/harness.mjs report <dir>
node --test bench/regression/heldout-v3.test.mjs     # the set is well formed and wired in
```

## Known limits

- One person wrote the apps, the regressions, and the oracle. The regressions follow real bug classes, but they are not a sample of real regressions.
- The apps had real defects that earlier agents found; more may remain. An agent that finds one and leaves its `verify.sh` failing scores as a false alarm, which lowers its catch rate for a reason that has nothing to do with regressions.
- Some `cronlite` checks wait on the wall clock for a few seconds at a time, and the whole `cronlite` oracle takes about a minute. On a heavily loaded machine its timings have room to spare, but they are timings.
- Regressions in the `installed` and `interop` rows need tools beyond the app's own runtime to see (`npm pack`, GNU tar, `jq`). An agent has the same tools.
