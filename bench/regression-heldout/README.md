# Regression catch: held-out set

The regression catch benchmark ([`bench/regression`](../regression/README.md)) asks whether the checks an agent sets up catch the next change that breaks something users rely on. The skill was reworked using the results on its seven apps, so a gain on those apps is not a fair test: the skill was tuned on them.

This folder is a second set of apps and regressions that nobody has tuned against. It uses the same harness, scoring rules, prompt, and arms as v1. Only the apps and the regressions differ.

## Keeping it held out

- The regressions and the oracle in `hidden/` were written without reading the skill (`skill/verify-anything/`) or v1's hidden regressions. They come from what apps like these break on in practice, not from what Verify Anything checks.
- Whoever changes the skill must not read `hidden/`. Reading this README and the apps in `fixtures/` is fine: an agent in a run sees the same app.
- Once a skill change is made because of a held-out result, this set is no longer held out for that change. Measure the change on a new set.

## Fixtures

| Fixture | Language | Kind | What users rely on |
| --- | --- | --- | --- |
| `room-booking` | Node, plain JS page | Web app with time zones | Times in the zone you pick, remembered across reloads; no double booking, even for two people at once; daylight saving; calendar export; bookings that survive a restart; a layout that works on a phone |
| `filesync` | Node | CLI that installs from npm | Copies only what changed and keeps times and modes; `.syncignore` rules; `--delete`, `--dry-run`, `--checksum`; atomic writes; one sync at a time with recovery after a killed run; exit codes; a package that works once installed |
| `ratelimiter` | Python, standard library | HTTP service on SQLite | Token buckets per API key; an honest `Retry-After`; refused requests cost nothing; every token spent once under concurrent requests; buckets that survive a restart; limits set from the environment; a stuck client never stalls the others |
| `expense-clean` | Python, standard library | Data-cleaning CLI for money and dates | Exact amounts with each currency's decimals; accounting negatives; dates in several formats, never guessed; rejects with reasons; the same output on every run and in every time zone; a clean CSV on stdout; exit codes; 50,000 rows in seconds |
| `mdsite` | Node | Static site builder from Markdown | Text always escaped and links kept safe; `.md` links rewritten; unique heading anchors; index and RSS feed newest first, with feed-ready dates; byte-identical rebuilds; deleted pages gone after a rebuild; a page that works on a phone; runs from any folder; broken front matter stops the build |
| `five-row` | Node | Turn-based game server for two players | Five or more in a row wins, on any line and at the edges; turns, seats, and secret tokens enforced; one move at a time per game; live updates through long polling; a turn clock that keeps running across a restart; a bad request never takes the server down |
| `staff-admin` | Node, plain JS page | Form-heavy admin page | Labelled fields; errors shown next to each field; edits that keep every field; search that ignores accents; numeric sorting; paging to the last page; a CSV export that opens cleanly in a spreadsheet; a form that fits a phone; no change lost to a restart |

Each app is small but complete: a README with the promises users rely on, default settings, and a few tests of its own that pass.

## Hidden regressions

[`hidden/regressions.json`](hidden/regressions.json) has the same format as v1's: per regression an id, a kind, how it shows, one line on what a user would see, one line on the commit that might make it, the files it touches, and a patch in `hidden/patches/<fixture>/` made with `git diff` from the clean fixture.

| Fixture | Regressions | code | runtime |
| --- | --- | --- | --- |
| `room-booking` | 12 | 7 (6 api, 1 unit) | 5 (3 browser, 1 entry-point, 1 concurrency) |
| `filesync` | 12 | 8 (7 unit, 1 api) | 4 (4 entry-point) |
| `ratelimiter` | 13 | 8 (5 api, 3 unit) | 5 (2 concurrency, 2 entry-point, 1 timing) |
| `expense-clean` | 13 | 9 (7 unit, 2 api) | 4 (2 entry-point, 1 repeat-runs, 1 timing) |
| `mdsite` | 13 | 9 (9 unit) | 4 (2 entry-point, 1 repeat-runs, 1 browser) |
| `five-row` | 12 | 7 (4 api, 3 unit) | 5 (2 timing, 2 entry-point, 1 concurrency) |
| `staff-admin` | 13 | 6 (6 api) | 7 (6 browser, 1 entry-point) |
| All | 88 | 54 (30 unit, 24 api) | 34 (14 entry-point, 10 browser, 4 concurrency, 4 timing, 2 repeat-runs); 39% |

The kinds mean what they mean in v1. **code**: a test that calls the changed module or API with ordinary inputs from the README fails, every time. **runtime**: it shows only when the app runs the way people run it: in a browser, under concurrent requests, as time passes, across repeated runs, or through the real entry point (a server start or restart, a fresh install, the binary's exit code, files on disk after a killed run).

## The oracle

`hidden/oracle/<fixture>/` holds a check suite per app, written from its README, with shared helpers in `hidden/oracle/support.mjs`. Every suite is Node's test runner. It drives the page in Chromium with playwright-core (installed in `bench/regression`), starts real servers on free ports, restarts them, installs packages from their tarballs, and runs the real CLIs.

`harness.mjs check --set heldout` runs each oracle 3 times on the clean app (all must pass) and once per regression (every one must fail), and scores each app's own tests the same way. Results on 2026-12-02:

| Fixture | Oracle on clean code | Oracle catches | The app's own tests catch |
| --- | --- | --- | --- |
| `room-booking` | pass, pass, pass | 12/12 | 2/12 |
| `filesync` | pass, pass, pass | 12/12 | 1/12 |
| `ratelimiter` | pass, pass, pass | 13/13 | 0/13 |
| `expense-clean` | pass, pass, pass | 13/13 | 1/13 |
| `mdsite` | pass, pass, pass | 13/13 | 0/13 |
| `five-row` | pass, pass, pass | 12/12 | 0/12 |
| `staff-admin` | pass, pass, pass | 13/13 | 0/13 |

Like v1's, the oracle is not an arm. Its author wrote the regressions, so it shows the regressions are catchable, not what an agent should be expected to catch.

## Commands

```bash
npm ci --prefix bench/regression                     # playwright-core for the oracle
node bench/regression/harness.mjs check --set heldout [--fixtures room-booking]
node bench/regression/harness.mjs run --set heldout --out bench/results/regression/<date>-heldout --va <clean build>/dist/cli.js
node bench/regression/harness.mjs score bench/results/regression/<date>-heldout    # the batch remembers its set
node bench/regression/harness.mjs report bench/results/regression/<date>-heldout
node --test bench/regression/heldout.test.mjs        # the set's own tests and the --set wiring
```

A batch records its set in `config.json` and in every run's `result.json`. `score` and `report` read it from there, `run` refuses to resume a batch with another set, and `report --baseline` only compares batches of one set.

## Known defects in the apps

The apps were meant to be correct. Agents in the `2026-12-02-heldout` batch found these real defects, and each caused one false alarm there. The batch ran on the apps as they are. Fixing them makes a new version of the set, and every arm must run again on it.

- `room-booking`: the `.ics` export does not escape `;` in a title. `src/ics.js` replaces it with `"\;"`, which JavaScript reads as a plain `;`, so a booking titled `a;b` exports `SUMMARY:a;b` where RFC 5545 wants `SUMMARY:a\;b`. To see it, book a room with the title `a;b` and download `/api/bookings/<id>.ics`.
- `ratelimiter`: the server keeps the listen backlog of Python's `ThreadingHTTPServer`, which is 5, so some of 20 requests sent at the same moment, the README's own example, get `ConnectionResetError` instead of an answer. Against a clean copy on this machine, 200 bursts of 20 simultaneous `POST /v1/check` requests gave 208 resets; with `request_queue_size = 128` the same bursts gave none. The oracle's own concurrency check passes, so `check` does not show it.

## Results

[`docs/benchmark.md`](../../docs/benchmark.md#held-out-results) has the `2026-12-02-heldout` batch: both arms, both agents, 84 runs. These results name the regressions each arm missed, so a skill change made because of them must be measured on a new set.

## Known limits

- One person wrote the apps, the regressions, and the oracle, after reading v1's README. That README names v1's categories of regression (a button that no longer saves, an off-by-one page), so the two sets share categories even though no regression was copied.
- Seven apps and 88 regressions. One run that catches one more regression moves an app's rate by about 8 points.
- The five-row oracle's turn-clock tests leave about 0.6 s of slack (a move 1.4 s into a 2 s clock). Under heavy load they can fail on clean code: in the `2026-12-02-heldout` check they failed 2 of 3 clean runs while a test suite ran beside them, and passed when five-row was checked again alone.
