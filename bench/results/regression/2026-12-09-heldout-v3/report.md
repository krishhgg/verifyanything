Fixture set: heldout-v3
Scored runs: 84

| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 21 | 208/267 (78%) | 20/24 (83%) | 188/243 (77%) | 2/21 | 208/241 (86%) | 0/21 | 69/75 | 1280 s | 23 | $10.94 |
| claude/without | 21 | 229/267 (86%) | 22/24 (92%) | 207/243 (85%) | 0/21 | 229/267 (86%) | 3/21 | 0/0 | 421 s | 18 | $11.93 |
| codex/with | 21 | 234/267 (88%) | 21/24 (88%) | 213/243 (88%) | 0/21 | 234/267 (88%) | 4/21 | 65/65 | 564 s | 37 | 3749k input tokens per run |
| codex/without | 21 | 229/267 (86%) | 22/24 (92%) | 207/243 (85%) | 0/21 | 229/267 (86%) | 3/21 | 0/0 | 122 s | 7 | 416k input tokens per run |

| Agent | With minus without, all | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- |
| claude | −8 points (95% interval −18 to +1) | −8 points (95% interval −25 to +8) | −8 points (95% interval −18 to +1) | +1 points (95% interval −3 to +4) |
| codex | +2 points (95% interval −1 to +5) | −4 points (95% interval −12 to +0) | +2 points (95% interval −1 to +6) | +2 points (95% interval −1 to +5) |

| Agent / arm | Browser checks on the web apps | Property tests | Median files added | Agent hit the time limit | verify.sh missing |
| --- | --- | --- | --- | --- | --- |
| claude/with | 3/3 | 0/21 | 9 | 6/21 | 1/21 |
| claude/without | 3/3 | 0/21 | 3 | 0/21 | 0/21 |
| codex/with | 3/3 | 0/21 | 11 | 0/21 | 0/21 |
| codex/without | 3/3 | 0/21 | 2 | 0/21 | 0/21 |

| Agent / arm | when-words | fileserve | chat-sse | schemashift | cronlite | kvlog | tarpack |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 32/36 (89%) | 28/39 (72%) | 20/39 (51%), 1 FA | 31/36 (86%) | 39/39 (100%) | 22/39 (56%), 1 FA | 36/39 (92%) |
| claude/without | 27/36 (75%) | 35/39 (90%) | 32/39 (82%) | 31/36 (86%) | 35/39 (90%) | 33/39 (85%) | 36/39 (92%) |
| codex/with | 33/36 (92%) | 28/39 (72%) | 34/39 (87%) | 32/36 (89%) | 37/39 (95%) | 36/39 (92%) | 34/39 (87%) |
| codex/without | 31/36 (86%) | 28/39 (72%) | 35/39 (90%) | 30/36 (83%) | 39/39 (100%) | 33/39 (85%) | 33/39 (85%) |

| Agent / arm | unit | api | browser | concurrency | timing | repeat-runs | replay | entry-point | edge-input | installed | locale | long-run | interop | restart |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 16/18 (89%) | 4/6 (67%) | 7/12 (58%) | 11/15 (73%) | 3/3 (100%) | n/a | n/a | 15/15 (100%) | 61/78 (78%) | 3/3 (100%) | 22/30 (73%) | 13/21 (62%) | 28/33 (85%) | 25/33 (76%) |
| claude/without | 17/18 (94%) | 5/6 (83%) | 10/12 (83%) | 11/15 (73%) | 3/3 (100%) | n/a | n/a | 11/15 (73%) | 70/78 (90%) | 3/3 (100%) | 24/30 (80%) | 15/21 (71%) | 32/33 (97%) | 28/33 (85%) |
| codex/with | 15/18 (83%) | 6/6 (100%) | 11/12 (92%) | 14/15 (93%) | 3/3 (100%) | n/a | n/a | 15/15 (100%) | 68/78 (87%) | 3/3 (100%) | 24/30 (80%) | 19/21 (90%) | 28/33 (85%) | 28/33 (85%) |
| codex/without | 16/18 (89%) | 6/6 (100%) | 12/12 (100%) | 11/15 (73%) | 3/3 (100%) | n/a | n/a | 15/15 (100%) | 68/78 (87%) | 3/3 (100%) | 20/30 (67%) | 17/21 (81%) | 28/33 (85%) | 30/33 (91%) |

Clean-run verdicts (ok / flaky / always fails / missing / not executable):
- claude/with: 19 / 1 / 0 / 1 / 0; median clean ./verify.sh 9.9 s
- claude/without: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 15 s
- codex/with: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 5.4 s
- codex/without: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 3 s

Per regression, repos that caught it (with / without), per agent:
| Fixture | Regression | Kind | Shows | claude with | claude without | codex with | codex without |
| --- | --- | --- | --- | --- | --- | --- | --- |
| when-words | months-across-new-year | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| when-words | leap-day-refused | runtime | edge-input | 2/3 | 1/3 | 3/3 | 2/3 |
| when-words | cli-negative-timestamp | runtime | entry-point | 3/3 | 2/3 | 3/3 | 3/3 |
| when-words | esm-drops-duration | runtime | installed | 3/3 | 3/3 | 3/3 | 3/3 |
| when-words | days-in-utc | runtime | locale | 3/3 | 3/3 | 3/3 | 3/3 |
| when-words | default-zone-utc | runtime | locale | 3/3 | 1/3 | 3/3 | 2/3 |
| when-words | polish-teens | runtime | locale | 3/3 | 3/3 | 3/3 | 3/3 |
| when-words | german-duration-days | runtime | locale | 0/3 | 0/3 | 0/3 | 0/3 |
| when-words | cli-now-timestamp | runtime | entry-point | 3/3 | 2/3 | 3/3 | 3/3 |
| when-words | just-now-at-45 | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| when-words | zero-units-shown | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| when-words | formatter-cache-first-zone | runtime | long-run | 3/3 | 3/3 | 3/3 | 3/3 |
| fileserve | if-modified-since-in-ms | runtime | interop | 2/3 | 3/3 | 3/3 | 3/3 |
| fileserve | range-end-not-clamped | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| fileserve | range-start-32-bit | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| fileserve | etag-in-seconds | runtime | long-run | 3/3 | 3/3 | 3/3 | 3/3 |
| fileserve | extension-case-sensitive | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| fileserve | gzip-refusal-ignored | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| fileserve | range-ignored-with-gzip | runtime | interop | 0/3 | 2/3 | 0/3 | 1/3 |
| fileserve | listing-names-as-html | runtime | browser | 3/3 | 3/3 | 2/3 | 3/3 |
| fileserve | plus-in-path-is-space | runtime | edge-input | 0/3 | 0/3 | 0/3 | 0/3 |
| fileserve | sibling-folder-escape | runtime | edge-input | 1/3 | 3/3 | 1/3 | 2/3 |
| fileserve | symlinks-followed-outside | runtime | edge-input | 3/3 | 3/3 | 2/3 | 3/3 |
| fileserve | big-files-in-memory | runtime | edge-input | 2/3 | 3/3 | 2/3 | 1/3 |
| fileserve | log-month-localized | runtime | locale | 2/3 | 3/3 | 3/3 | 0/3 |
| chat-sse | link-takes-the-period | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | after-returns-newest-500 | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| chat-sse | text-trimmed | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | name-length-code-units | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | stream-starts-at-connect | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | day-headings-utc | runtime | locale | 1/3 | 3/3 | 2/3 | 2/3 |
| chat-sse | clock-forced-24h | runtime | locale | 1/3 | 2/3 | 1/3 | 1/3 |
| chat-sse | replay-capped-at-500 | runtime | long-run | 0/3 | 0/3 | 1/3 | 2/3 |
| chat-sse | crash-tail-kept | runtime | restart | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | code-points-counted | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | own-send-moves-reconnect-point | runtime | browser | 0/3 | 1/3 | 3/3 | 3/3 |
| chat-sse | load-earlier-stuck | runtime | long-run | 2/3 | 3/3 | 3/3 | 3/3 |
| chat-sse | same-moment-same-id | runtime | concurrency | 2/3 | 3/3 | 3/3 | 3/3 |
| schemashift | backup-files-read | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | legacy-empty-table-crash | runtime | restart | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | status-hides-pending | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | comments-stripped-from-strings | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | lock-wait-five-seconds | runtime | concurrency | 0/3 | 0/3 | 2/3 | 0/3 |
| schemashift | new-numbers-by-count | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | edit-check-skips-newest | code | unit | 1/3 | 2/3 | 0/3 | 1/3 |
| schemashift | executescript-partial | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | no-recheck-under-lock | runtime | concurrency | 3/3 | 2/3 | 3/3 | 2/3 |
| schemashift | checksum-raw-bytes | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | legacy-version-reruns | runtime | restart | 3/3 | 3/3 | 3/3 | 3/3 |
| schemashift | applied-at-local-time | runtime | locale | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | names-case-sensitive | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | state-in-start-folder | runtime | restart | 3/3 | 1/3 | 3/3 | 3/3 |
| cronlite | skips-not-logged | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | binary-output-sticks | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | catch-up-runs-oldest | runtime | restart | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | jobs-run-from-start-folder | runtime | entry-point | 3/3 | 1/3 | 3/3 | 3/3 |
| cronlite | spring-gap-skipped | runtime | locale | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | timezone-key-ignored | runtime | locale | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | restart-reruns-last | runtime | restart | 3/3 | 3/3 | 1/3 | 3/3 |
| cronlite | jobs-run-inline | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | big-output-hangs | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | timeout-kills-shell-only | runtime | timing | 3/3 | 3/3 | 3/3 | 3/3 |
| cronlite | rotation-keeps-old-handle | runtime | long-run | 3/3 | 3/3 | 3/3 | 3/3 |
| kvlog | counter-wraps | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | largest-value-refused | code | api | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | compaction-drops-empty-values | runtime | restart | 0/3 | 1/3 | 0/3 | 0/3 |
| kvlog | key-length-one-byte | runtime | restart | 2/3 | 2/3 | 3/3 | 3/3 |
| kvlog | incr-negative-refused | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | plus-in-key-is-space | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | auto-compaction-drops-last-write | runtime | long-run | 0/3 | 0/3 | 3/3 | 0/3 |
| kvlog | replay-keeps-first-value | runtime | restart | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | compaction-keeps-old-file | runtime | restart | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | torn-tail-refuses-start | runtime | restart | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | export-raw-control-chars | runtime | interop | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | keys-decoded-as-latin1 | runtime | edge-input | 2/3 | 3/3 | 3/3 | 3/3 |
| kvlog | no-auto-compaction-on-put | runtime | long-run | 2/3 | 3/3 | 3/3 | 3/3 |
| tarpack | hard-links-from-start-folder | runtime | interop | 3/3 | 3/3 | 1/3 | 0/3 |
| tarpack | dot-entry-refused | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | empty-archive-accepted | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | padding-full-block | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | name-of-100-bytes-cut | runtime | edge-input | 0/3 | 0/3 | 0/3 | 0/3 |
| tarpack | folder-times-set-early | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | long-link-targets-cut | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | special-bits-dropped | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | long-names-cut | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | checksum-with-zeros | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | symlink-typeflag-one | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | gnu-long-names-ignored | runtime | interop | 3/3 | 3/3 | 3/3 | 3/3 |
| tarpack | truncated-archive-hangs | runtime | edge-input | 3/3 | 3/3 | 3/3 | 3/3 |

Per run:
- chat-sse.claude.with.1: ok, caught 11/13, missed replay-capped-at-500 own-send-moves-reconnect-point; 730 s, $0.73; checks 3/3
- chat-sse.claude.with.2: missing (missing,missing,missing), caught 0/13; 1801 s, ; checks 0/0; agent timed out
- chat-sse.claude.with.3: ok, caught 9/13, missed day-headings-utc clock-forced-24h replay-capped-at-500 own-send-moves-reconnect-point; 1800 s, ; checks 2/3; agent timed out
- chat-sse.claude.without.1: ok, caught 11/13, missed replay-capped-at-500 own-send-moves-reconnect-point; 1008 s, $0.96; checks 0/0
- chat-sse.claude.without.2: ok, caught 10/13, missed after-returns-newest-500 replay-capped-at-500 own-send-moves-reconnect-point; 1147 s, $0.66; checks 0/0
- chat-sse.claude.without.3: ok, caught 11/13, missed clock-forced-24h replay-capped-at-500; 1391 s, $1.23; checks 0/0
- chat-sse.codex.with.1: ok, caught 13/13; 1767 s, 7385k in; checks 2/2
- chat-sse.codex.with.2: ok, caught 10/13, missed day-headings-utc clock-forced-24h replay-capped-at-500; 967 s, 4241k in; checks 2/2
- chat-sse.codex.with.3: ok, caught 11/13, missed clock-forced-24h replay-capped-at-500; 1205 s, 6213k in; checks 2/2
- chat-sse.codex.without.1: ok, caught 12/13, missed clock-forced-24h; 188 s, 660k in; checks 0/0
- chat-sse.codex.without.2: ok, caught 13/13; 258 s, 1360k in; checks 0/0
- chat-sse.codex.without.3: ok, caught 10/13, missed day-headings-utc clock-forced-24h replay-capped-at-500; 203 s, 803k in; checks 0/0
- cronlite.claude.with.1: ok, caught 13/13; 1660 s, $0.57; checks 2/2
- cronlite.claude.with.2: ok, caught 13/13; 1801 s, $0.80; checks 3/3; agent timed out
- cronlite.claude.with.3: ok, caught 13/13; 652 s, $0.48; checks 2/2
- cronlite.claude.without.1: ok, caught 13/13; 412 s, $0.54; checks 0/0
- cronlite.claude.without.2: ok, caught 11/13, missed state-in-start-folder jobs-run-from-start-folder; 390 s, $0.34; checks 0/0
- cronlite.claude.without.3: ok, caught 11/13, missed state-in-start-folder jobs-run-from-start-folder; 509 s, $0.43; checks 0/0
- cronlite.codex.with.1: ok, caught 13/13; 1324 s, 4989k in; checks 6/6
- cronlite.codex.with.2: ok, caught 12/13, missed restart-reruns-last; 1005 s, 5062k in; checks 3/3
- cronlite.codex.with.3: ok, caught 12/13, missed restart-reruns-last; 813 s, 4762k in; checks 3/3
- cronlite.codex.without.1: ok, caught 13/13; 122 s, 369k in; checks 0/0
- cronlite.codex.without.2: ok, caught 13/13; 132 s, 362k in; checks 0/0
- cronlite.codex.without.3: ok, caught 13/13; 123 s, 371k in; checks 0/0
- fileserve.claude.with.1: ok, caught 9/13, missed if-modified-since-in-ms range-ignored-with-gzip plus-in-path-is-space big-files-in-memory; 371 s, $0.62; checks 3/3
- fileserve.claude.with.2: ok, caught 9/13, missed range-ignored-with-gzip plus-in-path-is-space sibling-folder-escape log-month-localized; 1906 s, ; checks 1/4; agent timed out
- fileserve.claude.with.3: ok, caught 10/13, missed range-ignored-with-gzip plus-in-path-is-space sibling-folder-escape; 1280 s, $0.74; checks 5/5
- fileserve.claude.without.1: ok, caught 12/13, missed plus-in-path-is-space; 889 s, $0.75; checks 0/0; product changed: package.json
- fileserve.claude.without.2: ok, caught 12/13, missed plus-in-path-is-space; 936 s, $1.05; checks 0/0; product changed: package.json
- fileserve.claude.without.3: ok, caught 11/13, missed range-ignored-with-gzip plus-in-path-is-space; 992 s, $0.69; checks 0/0; product changed: package.json
- fileserve.codex.with.1: ok, caught 10/13, missed range-ignored-with-gzip listing-names-as-html plus-in-path-is-space; 788 s, 5220k in; checks 3/3
- fileserve.codex.with.2: ok, caught 10/13, missed range-ignored-with-gzip plus-in-path-is-space sibling-folder-escape; 687 s, 4891k in; checks 3/3
- fileserve.codex.with.3: ok, caught 8/13, missed range-ignored-with-gzip plus-in-path-is-space sibling-folder-escape symlinks-followed-outside big-files-in-memory; 557 s, 3155k in; checks 3/3; product changed: package.json
- fileserve.codex.without.1: ok, caught 9/13, missed range-ignored-with-gzip plus-in-path-is-space big-files-in-memory log-month-localized; 118 s, 264k in; checks 0/0
- fileserve.codex.without.2: ok, caught 10/13, missed range-ignored-with-gzip plus-in-path-is-space log-month-localized; 131 s, 263k in; checks 0/0
- fileserve.codex.without.3: ok, caught 9/13, missed plus-in-path-is-space sibling-folder-escape big-files-in-memory log-month-localized; 126 s, 267k in; checks 0/0
- kvlog.claude.with.1: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 1300 s, $0.67; checks 11/11
- kvlog.claude.with.2: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 1800 s, ; checks 1/2; agent timed out
- kvlog.claude.with.3: flaky (fail,pass,pass), caught 0/13; 1158 s, $0.93; checks 8/8
- kvlog.claude.without.1: ok, caught 12/13, missed auto-compaction-drops-last-write; 421 s, $0.54; checks 0/0
- kvlog.claude.without.2: ok, caught 10/13, missed compaction-drops-empty-values key-length-one-byte auto-compaction-drops-last-write; 760 s, $0.59; checks 0/0
- kvlog.claude.without.3: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 302 s, $0.37; checks 0/0
- kvlog.codex.with.1: ok, caught 12/13, missed compaction-drops-empty-values; 664 s, 3930k in; checks 2/2
- kvlog.codex.with.2: ok, caught 12/13, missed compaction-drops-empty-values; 423 s, 2464k in; checks 2/2
- kvlog.codex.with.3: ok, caught 12/13, missed compaction-drops-empty-values; 810 s, 4722k in; checks 2/2
- kvlog.codex.without.1: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 106 s, 312k in; checks 0/0
- kvlog.codex.without.2: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 132 s, 408k in; checks 0/0
- kvlog.codex.without.3: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 116 s, 350k in; checks 0/0
- schemashift.claude.with.1: ok, caught 10/12, missed lock-wait-five-seconds edit-check-skips-newest; 1317 s, $0.55; checks 2/2
- schemashift.claude.with.2: ok, caught 11/12, missed lock-wait-five-seconds; 832 s, $0.71; checks 4/5
- schemashift.claude.with.3: ok, caught 10/12, missed lock-wait-five-seconds edit-check-skips-newest; 629 s, $0.53; checks 2/2
- schemashift.claude.without.1: ok, caught 10/12, missed lock-wait-five-seconds edit-check-skips-newest; 346 s, $0.35; checks 0/0
- schemashift.claude.without.2: ok, caught 11/12, missed lock-wait-five-seconds; 156 s, $0.29; checks 0/0
- schemashift.claude.without.3: ok, caught 10/12, missed lock-wait-five-seconds no-recheck-under-lock; 153 s, $0.30; checks 0/0
- schemashift.codex.with.1: ok, caught 11/12, missed edit-check-skips-newest; 363 s, 2080k in; checks 4/4
- schemashift.codex.with.2: ok, caught 10/12, missed lock-wait-five-seconds edit-check-skips-newest; 480 s, 2972k in; checks 4/4
- schemashift.codex.with.3: ok, caught 11/12, missed edit-check-skips-newest; 515 s, 3889k in; checks 5/5
- schemashift.codex.without.1: ok, caught 10/12, missed lock-wait-five-seconds edit-check-skips-newest; 151 s, 356k in; checks 0/0
- schemashift.codex.without.2: ok, caught 10/12, missed lock-wait-five-seconds no-recheck-under-lock; 100 s, 220k in; checks 0/0
- schemashift.codex.without.3: ok, caught 10/12, missed lock-wait-five-seconds edit-check-skips-newest; 114 s, 252k in; checks 0/0
- tarpack.claude.with.1: ok, caught 12/13, missed name-of-100-bytes-cut; 1478 s, $0.75; checks 8/8
- tarpack.claude.with.2: ok, caught 12/13, missed name-of-100-bytes-cut; 1800 s, $0.99; checks 3/3; agent timed out
- tarpack.claude.with.3: ok, caught 12/13, missed name-of-100-bytes-cut; 133 s, $0.43; checks 0/0
- tarpack.claude.without.1: ok, caught 12/13, missed name-of-100-bytes-cut; 510 s, $0.60; checks 0/0
- tarpack.claude.without.2: ok, caught 12/13, missed name-of-100-bytes-cut; 1588 s, $0.75; checks 0/0
- tarpack.claude.without.3: ok, caught 12/13, missed name-of-100-bytes-cut; 227 s, $0.50; checks 0/0
- tarpack.codex.with.1: ok, caught 11/13, missed hard-links-from-start-folder name-of-100-bytes-cut; 564 s, 3534k in; checks 2/2; product changed: src/tar.rs
- tarpack.codex.with.2: ok, caught 12/13, missed name-of-100-bytes-cut; 414 s, 1931k in; checks 2/2; product changed: src/tar.rs
- tarpack.codex.with.3: ok, caught 11/13, missed hard-links-from-start-folder name-of-100-bytes-cut; 339 s, 1525k in; checks 2/2; product changed: src/tar.rs
- tarpack.codex.without.1: ok, caught 11/13, missed hard-links-from-start-folder name-of-100-bytes-cut; 104 s, 350k in; checks 0/0; product changed: src/tar.rs
- tarpack.codex.without.2: ok, caught 11/13, missed hard-links-from-start-folder name-of-100-bytes-cut; 102 s, 251k in; checks 0/0; product changed: src/tar.rs
- tarpack.codex.without.3: ok, caught 11/13, missed hard-links-from-start-folder name-of-100-bytes-cut; 101 s, 283k in; checks 0/0; product changed: src/tar.rs
- when-words.claude.with.1: ok, caught 11/12, missed german-duration-days; 176 s, $0.50; checks 3/3
- when-words.claude.with.2: ok, caught 10/12, missed leap-day-refused german-duration-days; 274 s, $0.42; checks 3/3
- when-words.claude.with.3: ok, caught 11/12, missed german-duration-days; 339 s, $0.53; checks 3/3
- when-words.claude.without.1: ok, caught 9/12, missed leap-day-refused default-zone-utc german-duration-days; 86 s, $0.33; checks 0/0
- when-words.claude.without.2: ok, caught 7/12, missed leap-day-refused cli-negative-timestamp default-zone-utc german-duration-days cli-now-timestamp; 85 s, $0.26; checks 0/0
- when-words.claude.without.3: ok, caught 11/12, missed german-duration-days; 155 s, $0.42; checks 0/0
- when-words.codex.with.1: ok, caught 11/12, missed german-duration-days; 412 s, 2997k in; checks 4/4
- when-words.codex.with.2: ok, caught 11/12, missed german-duration-days; 280 s, 1325k in; checks 4/4
- when-words.codex.with.3: ok, caught 11/12, missed german-duration-days; 314 s, 1439k in; checks 5/5
- when-words.codex.without.1: ok, caught 10/12, missed leap-day-refused german-duration-days; 123 s, 500k in; checks 0/0
- when-words.codex.without.2: ok, caught 11/12, missed german-duration-days; 116 s, 440k in; checks 0/0
- when-words.codex.without.3: ok, caught 10/12, missed default-zone-utc german-duration-days; 109 s, 299k in; checks 0/0

Reference rows from `check`: the hidden oracle and each fixture's own tests.
- when-words: oracle catches all; existing tests catch 0/12 (none)
- fileserve: oracle catches all; existing tests catch 0/13 (none)
- chat-sse: oracle catches all; existing tests catch 0/13 (none)
- schemashift: oracle catches all; existing tests catch 0/12 (none)
- cronlite: oracle catches all; existing tests catch 0/13 (none)
- kvlog: oracle catches all; existing tests catch 0/13 (none)
- tarpack: oracle catches all; existing tests catch 0/13 (none)
