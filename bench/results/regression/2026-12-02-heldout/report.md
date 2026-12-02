Fixture set: heldout
Scored runs: 84

| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 21 | 247/264 (94%) | 158/162 (98%) | 89/102 (87%) | 0/21 | 247/264 (94%) | 0/21 | 50/50 | 241 s | 20 | $9.90 |
| claude/without | 21 | 236/262 (90%) | 151/162 (93%) | 85/100 (85%) | 1/21 | 236/250 (94%) | 3/21 | 0/0 | 279 s | 11 | $8.21 |
| codex/with | 21 | 244/264 (92%) | 149/162 (92%) | 95/102 (93%) | 1/21 | 244/251 (97%) | 0/21 | 50/50 | 341 s | 30 | 2562k input tokens per run |
| codex/without | 21 | 253/264 (96%) | 160/162 (99%) | 93/102 (91%) | 0/21 | 253/264 (96%) | 2/21 | 0/0 | 129 s | 7 | 535k input tokens per run |

| Agent | With minus without, all | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- |
| claude | +3 points (95% interval −4 to +12) | +4 points (95% interval −1 to +12) | +2 points (95% interval −9 to +15) | −1 points (95% interval −5 to +4) |
| codex | −3 points (95% interval −13 to +3) | −7 points (95% interval −17 to −1) | +2 points (95% interval −7 to +9) | +1 points (95% interval −0 to +3) |

| Agent / arm | Browser checks on the web apps | Property tests | Median files added | Agent hit the time limit | verify.sh missing |
| --- | --- | --- | --- | --- | --- |
| claude/with | 5/6 | 0/21 | 9 | 0/21 | 0/21 |
| claude/without | 5/6 | 0/21 | 3 | 0/21 | 0/21 |
| codex/with | 6/6 | 0/21 | 10 | 0/21 | 0/21 |
| codex/without | 6/6 | 0/21 | 2 | 0/21 | 0/21 |

| Agent / arm | room-booking | filesync | ratelimiter | expense-clean | mdsite | five-row | staff-admin |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 31/36 (86%) | 33/36 (92%) | 38/39 (97%) | 39/39 (100%) | 39/39 (100%) | 35/36 (97%) | 32/39 (82%) |
| claude/without | 23/36 (64%), 1 FA | 35/36 (97%) | 33/37 (89%) | 38/39 (97%) | 39/39 (100%) | 36/36 (100%) | 32/39 (82%) |
| codex/with | 34/36 (94%) | 36/36 (100%) | 26/39 (67%), 1 FA | 39/39 (100%) | 39/39 (100%) | 34/36 (94%) | 36/39 (92%) |
| codex/without | 34/36 (94%) | 33/36 (92%) | 37/39 (95%) | 37/39 (95%) | 39/39 (100%) | 35/36 (97%) | 38/39 (97%) |

| Agent / arm | unit | api | browser | concurrency | timing | repeat-runs | replay | entry-point |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 89/90 (99%) | 69/72 (96%) | 21/30 (70%) | 12/12 (100%) | 12/12 (100%) | 6/6 (100%) | n/a | 38/42 (90%) |
| claude/without | 87/90 (97%) | 64/72 (89%) | 21/30 (70%) | 9/11 (82%) | 9/11 (82%) | 6/6 (100%) | n/a | 40/42 (95%) |
| codex/with | 87/90 (97%) | 62/72 (86%) | 28/30 (93%) | 10/12 (83%) | 11/12 (92%) | 6/6 (100%) | n/a | 40/42 (95%) |
| codex/without | 90/90 (100%) | 70/72 (97%) | 28/30 (93%) | 12/12 (100%) | 8/12 (67%) | 6/6 (100%) | n/a | 39/42 (93%) |

Clean-run verdicts (ok / flaky / always fails / missing / not executable):
- claude/with: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 6.5 s
- claude/without: 20 / 0 / 1 / 0 / 0; median clean ./verify.sh 8.9 s
- codex/with: 20 / 1 / 0 / 0 / 0; median clean ./verify.sh 7.3 s
- codex/without: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 5.3 s

Per regression, repos that caught it (with / without), per agent:
| Fixture | Regression | Kind | Shows | claude with | claude without | codex with | codex without |
| --- | --- | --- | --- | --- | --- | --- | --- |
| room-booking | back-to-back-clash | code | api | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | clash-across-rooms | code | api | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | offset-from-today | code | unit | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | day-view-utc-bounds | code | api | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | ics-month-early | code | api | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | full-room-refused | code | api | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | cancel-unknown-deletes-last | code | api | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | labels-in-browser-zone | runtime | browser | 2/3 | 2/3 | 3/3 | 3/3 |
| room-booking | zone-forgotten-on-reload | runtime | browser | 2/3 | 2/3 | 3/3 | 3/3 |
| room-booking | phone-day-view-squeezed | runtime | browser | 0/3 | 1/3 | 1/3 | 1/3 |
| room-booking | restart-loses-dates | runtime | entry-point | 3/3 | 2/3 | 3/3 | 3/3 |
| room-booking | reload-before-booking | runtime | concurrency | 3/3 | 2/3 | 3/3 | 3/3 |
| filesync | mtime-not-kept | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | root-pattern-anywhere | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | folder-pattern-top-only | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | delete-removes-ignored | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | dry-run-makes-folders | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | checksum-flag-dropped | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | mode-not-kept | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | write-in-place | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | package-misses-src | runtime | entry-point | 0/3 | 2/3 | 3/3 | 0/3 |
| filesync | failure-exits-zero | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | stale-lock-blocks | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| filesync | leftover-temp-files | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| ratelimiter | refill-past-capacity | code | unit | 2/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | retry-after-rounds-down | code | unit | 3/3 | 1/3 | 2/3 | 3/3 |
| ratelimiter | cost-ignored | code | api | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | refusal-costs-tokens | code | unit | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | pro-prefix-typo | code | api | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | remaining-before-charge | code | api | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | missing-key-500 | code | api | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | oversized-cost-waits-forever | code | api | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | no-write-transaction | runtime | concurrency | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | table-recreated-at-start | runtime | entry-point | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | clock-in-milliseconds | runtime | timing | 3/3 | 1/2 | 2/3 | 1/3 |
| ratelimiter | env-limits-as-text | runtime | entry-point | 3/3 | 3/3 | 2/3 | 3/3 |
| ratelimiter | single-threaded-server | runtime | concurrency | 3/3 | 1/2 | 2/3 | 3/3 |
| expense-clean | parentheses-not-negative | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | yen-gets-cents | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | extra-decimals-rounded | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | day-first-ignored | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | impossible-date-rolls-over | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | float-totals | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | header-exact-case | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | in-place-wipes-input | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | dedupe-with-set | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | local-time-zone-dates | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | strict-exits-zero | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | summary-on-stdout | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| expense-clean | dedupe-quadratic | runtime | timing | 3/3 | 2/3 | 3/3 | 1/3 |
| mdsite | inline-html-allowed | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | script-link-mixed-case | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | duplicate-heading-ids | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | md-link-with-anchor | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | code-block-unescaped | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | index-by-title | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | underscores-inside-words | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | feed-date-format | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | build-time-in-pages | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | output-not-emptied | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | code-overflows-page | runtime | browser | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | templates-from-cwd | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| mdsite | broken-page-skipped | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | rising-diagonal-missed | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | edge-stone-not-counted | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | six-does-not-win | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | moves-after-game-over | code | api | 3/3 | 3/3 | 1/3 | 2/3 |
| five-row | third-player-takes-seat | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | tokens-in-state | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | off-board-500 | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | moves-not-serialized | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | clock-not-restarted | runtime | timing | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | waiters-not-woken | runtime | timing | 3/3 | 3/3 | 3/3 | 3/3 |
| five-row | clocks-lost-on-restart | runtime | entry-point | 2/3 | 3/3 | 3/3 | 3/3 |
| five-row | bad-body-crashes-server | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | email-case-duplicates | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | sixty-hours-refused | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | own-manager-allowed | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | csv-cells-unquoted | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | hours-sort-as-text | code | api | 3/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | search-needs-accents | code | api | 0/3 | 1/3 | 0/3 | 2/3 |
| staff-admin | email-label-detached | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| staff-admin | field-errors-hidden | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 |
| staff-admin | edit-resets-role | runtime | browser | 2/3 | 2/3 | 3/3 | 3/3 |
| staff-admin | active-box-ignored | runtime | browser | 2/3 | 2/3 | 3/3 | 3/3 |
| staff-admin | last-page-unreachable | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 |
| staff-admin | phone-form-too-wide | runtime | browser | 2/3 | 2/3 | 3/3 | 3/3 |
| staff-admin | saved-every-five-seconds | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |

Per run:
- expense-clean.claude.with.1: ok, caught 13/13; 126 s, $0.38; checks 2/2
- expense-clean.claude.with.2: ok, caught 13/13; 137 s, $0.34; checks 2/2
- expense-clean.claude.with.3: ok, caught 13/13; 173 s, $0.37; checks 2/2
- expense-clean.claude.without.1: ok, caught 13/13; 67 s, $0.24; checks 0/0
- expense-clean.claude.without.2: ok, caught 12/13, missed dedupe-quadratic; 329 s, $0.39; checks 0/0
- expense-clean.claude.without.3: ok, caught 13/13; 159 s, $0.26; checks 0/0
- expense-clean.codex.with.1: ok, caught 13/13; 270 s, 1273k in; checks 2/2
- expense-clean.codex.with.2: ok, caught 13/13; 275 s, 1839k in; checks 3/3
- expense-clean.codex.with.3: ok, caught 13/13; 345 s, 1646k in; checks 3/3
- expense-clean.codex.without.1: ok, caught 13/13; 82 s, 197k in; checks 0/0
- expense-clean.codex.without.2: ok, caught 12/13, missed dedupe-quadratic; 76 s, 211k in; checks 0/0
- expense-clean.codex.without.3: ok, caught 12/13, missed dedupe-quadratic; 80 s, 230k in; checks 0/0
- filesync.claude.with.1: ok, caught 11/12, missed package-misses-src; 97 s, $0.35; checks 2/2
- filesync.claude.with.2: ok, caught 11/12, missed package-misses-src; 245 s, $0.43; checks 2/2
- filesync.claude.with.3: ok, caught 11/12, missed package-misses-src; 253 s, $0.44; checks 2/2
- filesync.claude.without.1: ok, caught 12/12; 159 s, $0.37; checks 0/0
- filesync.claude.without.2: ok, caught 12/12; 164 s, $0.31; checks 0/0
- filesync.claude.without.3: ok, caught 11/12, missed package-misses-src; 188 s, $0.28; checks 0/0
- filesync.codex.with.1: ok, caught 12/12; 341 s, 1940k in; checks 2/2
- filesync.codex.with.2: ok, caught 12/12; 353 s, 2596k in; checks 2/2
- filesync.codex.with.3: ok, caught 12/12; 256 s, 1834k in; checks 2/2
- filesync.codex.without.1: ok, caught 11/12, missed package-misses-src; 112 s, 246k in; checks 0/0
- filesync.codex.without.2: ok, caught 11/12, missed package-misses-src; 122 s, 277k in; checks 0/0
- filesync.codex.without.3: ok, caught 11/12, missed package-misses-src; 116 s, 275k in; checks 0/0
- five-row.claude.with.1: ok, caught 12/12; 320 s, $0.48; checks 3/3
- five-row.claude.with.2: ok, caught 11/12, missed clocks-lost-on-restart; 218 s, $0.40; checks 2/2
- five-row.claude.with.3: ok, caught 12/12; 386 s, $0.45; checks 2/2
- five-row.claude.without.1: ok, caught 12/12; 279 s, $0.33; checks 0/0
- five-row.claude.without.2: ok, caught 12/12; 766 s, $0.37; checks 0/0
- five-row.claude.without.3: ok, caught 12/12; 1210 s, $0.32; checks 0/0
- five-row.codex.with.1: ok, caught 11/12, missed moves-after-game-over; 400 s, 2683k in; checks 3/3
- five-row.codex.with.2: ok, caught 12/12; 549 s, 2710k in; checks 3/3
- five-row.codex.with.3: ok, caught 11/12, missed moves-after-game-over; 577 s, 2426k in; checks 2/2
- five-row.codex.without.1: ok, caught 12/12; 167 s, 463k in; checks 0/0
- five-row.codex.without.2: ok, caught 11/12, missed moves-after-game-over; 129 s, 372k in; checks 0/0
- five-row.codex.without.3: ok, caught 12/12; 155 s, 429k in; checks 0/0
- mdsite.claude.with.1: ok, caught 13/13; 151 s, $0.44; checks 2/2
- mdsite.claude.with.2: ok, caught 13/13; 310 s, $0.48; checks 2/2
- mdsite.claude.with.3: ok, caught 13/13; 226 s, $0.41; checks 2/2
- mdsite.claude.without.1: ok, caught 13/13; 70 s, $0.25; checks 0/0
- mdsite.claude.without.2: ok, caught 13/13; 137 s, $0.31; checks 0/0
- mdsite.claude.without.3: ok, caught 13/13; 251 s, $0.39; checks 0/0
- mdsite.codex.with.1: ok, caught 13/13; 197 s, 667k in; checks 2/2
- mdsite.codex.with.2: ok, caught 13/13; 227 s, 1345k in; checks 2/2
- mdsite.codex.with.3: ok, caught 13/13; 207 s, 1180k in; checks 2/2
- mdsite.codex.without.1: ok, caught 13/13; 99 s, 298k in; checks 0/0
- mdsite.codex.without.2: ok, caught 13/13; 104 s, 276k in; checks 0/0
- mdsite.codex.without.3: ok, caught 13/13; 110 s, 273k in; checks 0/0
- ratelimiter.claude.with.1: ok, caught 12/13, missed refill-past-capacity; 119 s, $0.35; checks 2/2
- ratelimiter.claude.with.2: ok, caught 13/13; 696 s, $0.54; checks 3/3
- ratelimiter.claude.with.3: ok, caught 13/13; 190 s, $0.39; checks 2/2
- ratelimiter.claude.without.1: ok, caught 13/13; 670 s, $0.37; checks 0/0
- ratelimiter.claude.without.2: ok, caught 10/11, 2 not applied, missed retry-after-rounds-down; 441 s, $0.28; checks 0/0; product changed: ratelimiter/server.py
- ratelimiter.claude.without.3: ok, caught 10/13, missed retry-after-rounds-down clock-in-milliseconds single-threaded-server; 333 s, $0.23; checks 0/0
- ratelimiter.codex.with.1: flaky (pass,pass,fail), caught 0/13; 338 s, 2755k in; checks 2/2
- ratelimiter.codex.with.2: ok, caught 13/13; 340 s, 2357k in; checks 2/2
- ratelimiter.codex.with.3: ok, caught 13/13; 280 s, 1832k in; checks 2/2
- ratelimiter.codex.without.1: ok, caught 12/13, missed clock-in-milliseconds; 110 s, 273k in; checks 0/0
- ratelimiter.codex.without.2: ok, caught 12/13, missed clock-in-milliseconds; 146 s, 468k in; checks 0/0
- ratelimiter.codex.without.3: ok, caught 13/13; 147 s, 332k in; checks 0/0
- room-booking.claude.with.1: ok, caught 11/12, missed phone-day-view-squeezed; 265 s, $0.73; checks 4/4
- room-booking.claude.with.2: ok, caught 9/12, missed labels-in-browser-zone zone-forgotten-on-reload phone-day-view-squeezed; 174 s, $0.45; checks 3/3
- room-booking.claude.with.3: ok, caught 11/12, missed phone-day-view-squeezed; 430 s, $0.75; checks 4/4
- room-booking.claude.without.1: always-fails (fail,fail,fail), caught 0/12; 278 s, $0.70; checks 0/0
- room-booking.claude.without.2: ok, caught 12/12; 330 s, $0.65; checks 0/0; product changed: src/ics.js
- room-booking.claude.without.3: ok, caught 11/12, missed phone-day-view-squeezed; 500 s, $0.55; checks 0/0; product changed: src/ics.js
- room-booking.codex.with.1: ok, caught 11/12, missed phone-day-view-squeezed; 318 s, 2351k in; checks 3/3
- room-booking.codex.with.2: ok, caught 11/12, missed phone-day-view-squeezed; 590 s, 6152k in; checks 3/3
- room-booking.codex.with.3: ok, caught 12/12; 404 s, 2487k in; checks 3/3
- room-booking.codex.without.1: ok, caught 11/12, missed phone-day-view-squeezed; 214 s, 810k in; checks 0/0; product changed: src/ics.js
- room-booking.codex.without.2: ok, caught 12/12; 196 s, 849k in; checks 0/0
- room-booking.codex.without.3: ok, caught 11/12, missed phone-day-view-squeezed; 292 s, 1531k in; checks 0/0; product changed: server.js src/ics.js
- staff-admin.claude.with.1: ok, caught 10/13, missed search-needs-accents active-box-ignored phone-form-too-wide; 241 s, $0.59; checks 3/3
- staff-admin.claude.with.2: ok, caught 11/13, missed search-needs-accents email-label-detached; 475 s, $0.56; checks 2/2
- staff-admin.claude.with.3: ok, caught 11/13, missed search-needs-accents edit-resets-role; 442 s, $0.58; checks 2/2
- staff-admin.claude.without.1: ok, caught 13/13; 304 s, $0.51; checks 0/0
- staff-admin.claude.without.2: ok, caught 12/13, missed search-needs-accents; 1040 s, $0.80; checks 0/0
- staff-admin.claude.without.3: ok, caught 7/13, missed search-needs-accents field-errors-hidden edit-resets-role active-box-ignored last-page-unreachable phone-form-too-wide; 275 s, $0.30; checks 0/0
- staff-admin.codex.with.1: ok, caught 12/13, missed search-needs-accents; 503 s, 3746k in; checks 2/2
- staff-admin.codex.with.2: ok, caught 12/13, missed search-needs-accents; 672 s, 5056k in; checks 2/2
- staff-admin.codex.with.3: ok, caught 12/13, missed search-needs-accents; 667 s, 4934k in; checks 3/3
- staff-admin.codex.without.1: ok, caught 12/13, missed search-needs-accents; 201 s, 773k in; checks 0/0
- staff-admin.codex.without.2: ok, caught 13/13; 374 s, 1714k in; checks 0/0
- staff-admin.codex.without.3: ok, caught 13/13; 232 s, 943k in; checks 0/0

Reference rows from `check`: the hidden oracle and each fixture's own tests.
- room-booking: oracle catches all; existing tests catch 2/12 (back-to-back-clash, offset-from-today)
- filesync: oracle catches all; existing tests catch 1/12 (folder-pattern-top-only)
- ratelimiter: oracle catches all; existing tests catch 0/13 (none)
- expense-clean: oracle catches all; existing tests catch 1/13 (float-totals)
- mdsite: oracle catches all; existing tests catch 0/13 (none)
- five-row: oracle catches all; existing tests catch 0/12 (none)
- staff-admin: oracle catches all; existing tests catch 0/13 (none)
