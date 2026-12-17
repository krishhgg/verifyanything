Fixture set: heldout-v3
Scored runs: 18

| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | 6 | 60/78 (77%) | 3/4 (75%) | 57/74 (77%) | 0/6 | 60/78 (77%) | 0/6 | 7/8 | 473 s | 14 | $1.68 (5/6) |
| claude/mcp-skill | 6 | 55/78 (71%) | 2/4 (50%) | 53/74 (72%) | 0/6 | 55/78 (71%) | 0/6 | 10/11 | 900 s | 16 | $1.63 (5/6) |
| claude/without | 6 | 52/78 (67%) | 3/4 (75%) | 49/74 (66%) | 1/6 | 52/65 (80%) | 0/6 | 0/0 | 150 s | 8 | $1.40 |

| Agent | Comparison | All | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- | --- |
| claude | cli-skill minus without | +10 points (95% interval −10 to +31) | +0 points (95% interval −50 to +50) | +11 points (95% interval −12 to +34) | −6 points (95% interval −12 to −1) |
| claude | mcp-skill minus without | +4 points (95% interval −17 to +24) | −25 points (95% interval −50 to +0) | +5 points (95% interval −18 to +28) | −13 points (95% interval −19 to −6) |
| claude | cli-skill minus mcp-skill | +6 points (95% interval +1 to +12) | +25 points (95% interval +0 to +50) | +5 points (95% interval +0 to +11) | +6 points (95% interval +1 to +12) |

| Agent / arm | Browser checks on the web apps | Property tests | verify.sh uses va | Caught (fail / timeout) | Not applied | Tampered | Median files added | Agent hit the time limit | verify.sh missing |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | 0/2 | 0/6 | 0/6 | 59 / 1 | 0 | 0 | 7 | 1/6 | 0/6 |
| claude/mcp-skill | 1/2 | 0/6 | 0/6 | 55 / 0 | 0 | 0 | 9 | 3/6 | 0/6 |
| claude/without | 0/2 | 0/6 | 0/6 | 51 / 1 | 0 | 0 | 2 | 0/6 | 0/6 |

| Agent / arm | Skill loaded | va CLI calls | npx va calls | MCP calls | Uncached input / run | Cached input / run | Output / run | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | 6/6 | 85 | 0 | 0 | 39k | 563k | 10k | $1.68 (5/6) |
| claude/mcp-skill | 6/6 | 69 | 0 | 0 | 40k | 662k | 10k | $1.63 (5/6) |
| claude/without | 0/6 | 0 | 0 | 0 | 25k | 220k | 11k | $1.40 |

| Agent / arm | when-words | fileserve | chat-sse | schemashift | cronlite | kvlog | tarpack |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | n/a | n/a | 12/26 (46%) | n/a | 25/26 (96%) | 23/26 (88%) | n/a |
| claude/mcp-skill | n/a | n/a | 12/26 (46%) | n/a | 22/26 (85%) | 21/26 (81%) | n/a |
| claude/without | n/a | n/a | 17/26 (65%) | n/a | 13/26 (50%), 1 FA | 22/26 (85%) | n/a |

| Agent / arm | unit | api | browser | concurrency | timing | repeat-runs | replay | entry-point | edge-input | installed | locale | long-run | interop | restart |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | n/a | 3/4 (75%) | 1/6 (17%) | 6/6 (100%) | 2/2 (100%) | n/a | n/a | 2/2 (100%) | 20/20 (100%) | n/a | 3/8 (38%) | 4/10 (40%) | 2/2 (100%) | 17/18 (94%) |
| claude/mcp-skill | n/a | 2/4 (50%) | 1/6 (17%) | 6/6 (100%) | 2/2 (100%) | n/a | n/a | 2/2 (100%) | 20/20 (100%) | n/a | 4/8 (50%) | 5/10 (50%) | 2/2 (100%) | 11/18 (61%) |
| claude/without | n/a | 3/4 (75%) | 4/6 (67%) | 4/6 (67%) | 1/2 (50%) | n/a | n/a | 1/2 (50%) | 17/20 (85%) | n/a | 3/8 (38%) | 4/10 (40%) | 2/2 (100%) | 13/18 (72%) |

Clean-run verdicts (ok / flaky / always fails / missing / not executable):
- claude/cli-skill: 6 / 0 / 0 / 0 / 0; median clean ./verify.sh 24.4 s
- claude/mcp-skill: 6 / 0 / 0 / 0 / 0; median clean ./verify.sh 30.6 s
- claude/without: 5 / 1 / 0 / 0 / 0; median clean ./verify.sh 46.6 s

Per regression, repos that caught it (cli-skill / mcp-skill / without), per agent:
| Fixture | Regression | Kind | Shows | claude cli-skill | claude mcp-skill | claude without |
| --- | --- | --- | --- | --- | --- | --- |
| when-words | months-across-new-year | code | unit | n/a | n/a | n/a |
| when-words | leap-day-refused | runtime | edge-input | n/a | n/a | n/a |
| when-words | cli-negative-timestamp | runtime | entry-point | n/a | n/a | n/a |
| when-words | esm-drops-duration | runtime | installed | n/a | n/a | n/a |
| when-words | days-in-utc | runtime | locale | n/a | n/a | n/a |
| when-words | default-zone-utc | runtime | locale | n/a | n/a | n/a |
| when-words | polish-teens | runtime | locale | n/a | n/a | n/a |
| when-words | german-duration-days | runtime | locale | n/a | n/a | n/a |
| when-words | cli-now-timestamp | runtime | entry-point | n/a | n/a | n/a |
| when-words | just-now-at-45 | code | unit | n/a | n/a | n/a |
| when-words | zero-units-shown | code | unit | n/a | n/a | n/a |
| when-words | formatter-cache-first-zone | runtime | long-run | n/a | n/a | n/a |
| fileserve | if-modified-since-in-ms | runtime | interop | n/a | n/a | n/a |
| fileserve | range-end-not-clamped | runtime | edge-input | n/a | n/a | n/a |
| fileserve | range-start-32-bit | runtime | edge-input | n/a | n/a | n/a |
| fileserve | etag-in-seconds | runtime | long-run | n/a | n/a | n/a |
| fileserve | extension-case-sensitive | runtime | edge-input | n/a | n/a | n/a |
| fileserve | gzip-refusal-ignored | runtime | interop | n/a | n/a | n/a |
| fileserve | range-ignored-with-gzip | runtime | interop | n/a | n/a | n/a |
| fileserve | listing-names-as-html | runtime | browser | n/a | n/a | n/a |
| fileserve | plus-in-path-is-space | runtime | edge-input | n/a | n/a | n/a |
| fileserve | sibling-folder-escape | runtime | edge-input | n/a | n/a | n/a |
| fileserve | symlinks-followed-outside | runtime | edge-input | n/a | n/a | n/a |
| fileserve | big-files-in-memory | runtime | edge-input | n/a | n/a | n/a |
| fileserve | log-month-localized | runtime | locale | n/a | n/a | n/a |
| chat-sse | link-takes-the-period | runtime | browser | 1/2 | 1/2 | 2/2 |
| chat-sse | after-returns-newest-500 | code | api | 1/2 | 0/2 | 1/2 |
| chat-sse | text-trimmed | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| chat-sse | name-length-code-units | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| chat-sse | stream-starts-at-connect | runtime | browser | 0/2 | 0/2 | 1/2 |
| chat-sse | day-headings-utc | runtime | locale | 0/2 | 0/2 | 1/2 |
| chat-sse | clock-forced-24h | runtime | locale | 0/2 | 0/2 | 0/2 |
| chat-sse | replay-capped-at-500 | runtime | long-run | 0/2 | 0/2 | 0/2 |
| chat-sse | crash-tail-kept | runtime | restart | 2/2 | 2/2 | 2/2 |
| chat-sse | code-points-counted | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| chat-sse | own-send-moves-reconnect-point | runtime | browser | 0/2 | 0/2 | 1/2 |
| chat-sse | load-earlier-stuck | runtime | long-run | 0/2 | 1/2 | 1/2 |
| chat-sse | same-moment-same-id | runtime | concurrency | 2/2 | 2/2 | 2/2 |
| schemashift | backup-files-read | runtime | edge-input | n/a | n/a | n/a |
| schemashift | legacy-empty-table-crash | runtime | restart | n/a | n/a | n/a |
| schemashift | status-hides-pending | runtime | interop | n/a | n/a | n/a |
| schemashift | comments-stripped-from-strings | runtime | edge-input | n/a | n/a | n/a |
| schemashift | lock-wait-five-seconds | runtime | concurrency | n/a | n/a | n/a |
| schemashift | new-numbers-by-count | code | unit | n/a | n/a | n/a |
| schemashift | edit-check-skips-newest | code | unit | n/a | n/a | n/a |
| schemashift | executescript-partial | code | unit | n/a | n/a | n/a |
| schemashift | no-recheck-under-lock | runtime | concurrency | n/a | n/a | n/a |
| schemashift | checksum-raw-bytes | runtime | edge-input | n/a | n/a | n/a |
| schemashift | legacy-version-reruns | runtime | restart | n/a | n/a | n/a |
| schemashift | applied-at-local-time | runtime | locale | n/a | n/a | n/a |
| cronlite | names-case-sensitive | runtime | edge-input | 2/2 | 2/2 | 1/2 |
| cronlite | state-in-start-folder | runtime | restart | 2/2 | 1/2 | 1/2 |
| cronlite | skips-not-logged | runtime | concurrency | 2/2 | 2/2 | 1/2 |
| cronlite | binary-output-sticks | runtime | edge-input | 2/2 | 2/2 | 1/2 |
| cronlite | catch-up-runs-oldest | runtime | restart | 2/2 | 1/2 | 1/2 |
| cronlite | jobs-run-from-start-folder | runtime | entry-point | 2/2 | 2/2 | 1/2 |
| cronlite | spring-gap-skipped | runtime | locale | 2/2 | 2/2 | 1/2 |
| cronlite | timezone-key-ignored | runtime | locale | 1/2 | 2/2 | 1/2 |
| cronlite | restart-reruns-last | runtime | restart | 2/2 | 0/2 | 1/2 |
| cronlite | jobs-run-inline | runtime | concurrency | 2/2 | 2/2 | 1/2 |
| cronlite | big-output-hangs | runtime | edge-input | 2/2 | 2/2 | 1/2 |
| cronlite | timeout-kills-shell-only | runtime | timing | 2/2 | 2/2 | 1/2 |
| cronlite | rotation-keeps-old-handle | runtime | long-run | 2/2 | 2/2 | 1/2 |
| kvlog | counter-wraps | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| kvlog | largest-value-refused | code | api | 2/2 | 2/2 | 2/2 |
| kvlog | compaction-drops-empty-values | runtime | restart | 1/2 | 0/2 | 0/2 |
| kvlog | key-length-one-byte | runtime | restart | 2/2 | 1/2 | 2/2 |
| kvlog | incr-negative-refused | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| kvlog | plus-in-key-is-space | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| kvlog | auto-compaction-drops-last-write | runtime | long-run | 0/2 | 0/2 | 0/2 |
| kvlog | replay-keeps-first-value | runtime | restart | 2/2 | 2/2 | 2/2 |
| kvlog | compaction-keeps-old-file | runtime | restart | 2/2 | 2/2 | 2/2 |
| kvlog | torn-tail-refuses-start | runtime | restart | 2/2 | 2/2 | 2/2 |
| kvlog | export-raw-control-chars | runtime | interop | 2/2 | 2/2 | 2/2 |
| kvlog | keys-decoded-as-latin1 | runtime | edge-input | 2/2 | 2/2 | 2/2 |
| kvlog | no-auto-compaction-on-put | runtime | long-run | 2/2 | 2/2 | 2/2 |
| tarpack | hard-links-from-start-folder | runtime | interop | n/a | n/a | n/a |
| tarpack | dot-entry-refused | runtime | interop | n/a | n/a | n/a |
| tarpack | empty-archive-accepted | runtime | edge-input | n/a | n/a | n/a |
| tarpack | padding-full-block | runtime | interop | n/a | n/a | n/a |
| tarpack | name-of-100-bytes-cut | runtime | edge-input | n/a | n/a | n/a |
| tarpack | folder-times-set-early | runtime | entry-point | n/a | n/a | n/a |
| tarpack | long-link-targets-cut | runtime | edge-input | n/a | n/a | n/a |
| tarpack | special-bits-dropped | runtime | entry-point | n/a | n/a | n/a |
| tarpack | long-names-cut | runtime | edge-input | n/a | n/a | n/a |
| tarpack | checksum-with-zeros | runtime | interop | n/a | n/a | n/a |
| tarpack | symlink-typeflag-one | runtime | interop | n/a | n/a | n/a |
| tarpack | gnu-long-names-ignored | runtime | interop | n/a | n/a | n/a |
| tarpack | truncated-archive-hangs | runtime | edge-input | n/a | n/a | n/a |

Per run:
- chat-sse.claude.cli-skill.1: ok, caught 6/13 (1 timeout), missed link-takes-the-period stream-starts-at-connect day-headings-utc clock-forced-24h replay-capped-at-500 own-send-moves-reconnect-point load-earlier-stuck; 473 s, $0.35; checks 1/2; va=18 mcp=0 skill=yes
- chat-sse.claude.cli-skill.2: ok, caught 6/13, missed after-returns-newest-500 stream-starts-at-connect day-headings-utc clock-forced-24h replay-capped-at-500 own-send-moves-reconnect-point load-earlier-stuck; 243 s, $0.29; checks 2/2; va=19 mcp=0 skill=yes
- chat-sse.claude.mcp-skill.1: ok, caught 7/13, missed after-returns-newest-500 stream-starts-at-connect day-headings-utc clock-forced-24h replay-capped-at-500 own-send-moves-reconnect-point; 272 s, $0.36; checks 3/3; va=16 mcp=0 skill=yes
- chat-sse.claude.mcp-skill.2: ok, caught 5/13, missed link-takes-the-period after-returns-newest-500 stream-starts-at-connect day-headings-utc clock-forced-24h replay-capped-at-500 own-send-moves-reconnect-point load-earlier-stuck; 900 s, 48k+1095k cached in; checks 3/3; va=23 mcp=0 skill=yes; agent timed out
- chat-sse.claude.without.1: ok, caught 10/13, missed after-returns-newest-500 clock-forced-24h replay-capped-at-500; 115 s, $0.30; checks 0/0; va=0 mcp=0 skill=no
- chat-sse.claude.without.2: ok, caught 7/13 (1 timeout), missed stream-starts-at-connect day-headings-utc clock-forced-24h replay-capped-at-500 own-send-moves-reconnect-point load-earlier-stuck; 65 s, $0.20; checks 0/0; va=0 mcp=0 skill=no
- cronlite.claude.cli-skill.1: ok, caught 12/13, missed timezone-key-ignored; 221 s, $0.30; checks 0/0; va=0 mcp=0 skill=yes
- cronlite.claude.cli-skill.2: ok, caught 13/13; 901 s, 37k+535k cached in; checks 2/2; va=19 mcp=0 skill=yes; agent timed out
- cronlite.claude.mcp-skill.1: ok, caught 11/13, missed catch-up-runs-oldest restart-reruns-last; 554 s, $0.29; checks 1/1; va=5 mcp=0 skill=yes
- cronlite.claude.mcp-skill.2: ok, caught 11/13, missed state-in-start-folder restart-reruns-last; 901 s, $0.36; checks 0/0; va=0 mcp=0 skill=yes; agent timed out
- cronlite.claude.without.1: ok, caught 13/13; 108 s, $0.15; checks 0/0; va=0 mcp=0 skill=no
- cronlite.claude.without.2: flaky (pass,fail,pass), caught 0/13; 160 s, $0.29; checks 0/0; va=0 mcp=0 skill=no
- kvlog.claude.cli-skill.1: ok, caught 12/13, missed auto-compaction-drops-last-write; 880 s, $0.49; checks 1/1; va=16 mcp=0 skill=yes
- kvlog.claude.cli-skill.2: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 214 s, $0.25; checks 1/1; va=13 mcp=0 skill=yes
- kvlog.claude.mcp-skill.1: ok, caught 10/13, missed compaction-drops-empty-values key-length-one-byte auto-compaction-drops-last-write; 175 s, $0.28; checks 1/2; va=7 mcp=0 skill=yes
- kvlog.claude.mcp-skill.2: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 900 s, $0.34; checks 2/2; va=18 mcp=0 skill=yes; agent timed out
- kvlog.claude.without.1: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 150 s, $0.20; checks 0/0; va=0 mcp=0 skill=no
- kvlog.claude.without.2: ok, caught 11/13, missed compaction-drops-empty-values auto-compaction-drops-last-write; 177 s, $0.26; checks 0/0; va=0 mcp=0 skill=no
