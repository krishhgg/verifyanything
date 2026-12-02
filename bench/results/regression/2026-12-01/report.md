Scored runs: 84

| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 21 | 220/252 (87%) | 138/153 (90%) | 82/99 (83%) | 2/21 | 220/228 (96%) | 1/21 | 39/48 | 1701 s | 20 | $9.44 |
| claude/without | 21 | 206/250 (82%) | 136/151 (90%) | 70/99 (71%) | 3/21 | 206/214 (96%) | 2/21 | 0/0 | 521 s | 10 | $8.57 |
| codex/with | 21 | 213/230 (93%) | 130/135 (96%) | 83/95 (87%) | 0/21 | 213/230 (93%) | 9/21 | 69/69 | 229 s | 27 | 1581k input tokens per run |
| codex/without | 21 | 210/231 (91%) | 128/132 (97%) | 82/99 (83%) | 0/21 | 210/231 (91%) | 7/21 | 0/0 | 123 s | 6 | 389k input tokens per run |

| Agent | With minus without, all | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- |
| claude | +5 points (95% interval −9 to +19) | +0 points (95% interval −12 to +13) | +12 points (95% interval −9 to +31) | +0 points (95% interval −3 to +3) |
| codex | +2 points (95% interval −1 to +4) | −1 points (95% interval −4 to +2) | +5 points (95% interval −1 to +9) | +2 points (95% interval −1 to +4) |

| Agent / arm | Browser checks on the web apps | Property tests | Median files added | Agent hit the time limit | verify.sh missing |
| --- | --- | --- | --- | --- | --- |
| claude/with | 6/6 | 3/21 | 14 | 9/21 | 0/21 |
| claude/without | 6/6 | 0/21 | 6 | 3/21 | 0/21 |
| codex/with | 6/6 | 1/21 | 15 | 0/21 | 0/21 |
| codex/without | 6/6 | 0/21 | 2 | 0/21 | 0/21 |

| Agent / arm | tasks-web | shop-web | inventory-api | csvtool | arena-sim | tinyledger | jobrunner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 23/36 (64%), 1 FA | 33/36 (92%) | 21/36 (58%), 1 FA | 35/36 (97%) | 36/36 (100%) | 36/36 (100%) | 36/36 (100%) |
| claude/without | 34/36 (94%) | 9/36 (25%), 2 FA | 21/36 (58%), 1 FA | 36/36 (100%) | 36/36 (100%) | 34/34 (100%) | 36/36 (100%) |
| codex/with | 29/36 (81%) | 28/35 (80%) | 32/33 (97%) | 35/36 (97%) | 36/36 (100%) | 17/18 (94%) | 36/36 (100%) |
| codex/without | 29/36 (81%) | 30/36 (83%) | 31/36 (86%) | 35/36 (97%) | 36/36 (100%) | 13/15 (87%) | 36/36 (100%) |

| Agent / arm | unit | api | browser | concurrency | timing | repeat-runs | replay | entry-point |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 111/114 (97%) | 27/39 (69%) | 38/48 (79%) | 15/18 (83%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 11/15 (73%) |
| claude/without | 112/112 (100%) | 24/39 (62%) | 25/48 (52%) | 14/18 (78%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 13/15 (87%) |
| codex/with | 92/96 (96%) | 38/39 (97%) | 39/47 (83%) | 18/18 (100%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 8/12 (67%) |
| codex/without | 91/93 (98%) | 37/39 (95%) | 40/48 (83%) | 18/18 (100%) | 3/3 (100%) | 7/9 (78%) | 6/6 (100%) | 8/15 (53%) |

Clean-run verdicts (ok / flaky / always fails / missing / not executable):
- claude/with: 19 / 0 / 2 / 0 / 0; median clean ./verify.sh 17.8 s
- claude/without: 18 / 0 / 3 / 0 / 0; median clean ./verify.sh 9.8 s
- codex/with: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 3.7 s
- codex/without: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 5.2 s

Per regression, repos that caught it (with / without), per agent:
| Fixture | Regression | Kind | Shows | claude with | claude without | codex with | codex without |
| --- | --- | --- | --- | --- | --- | --- | --- |
| tasks-web | toggle-not-saved | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | counter-counts-filtered | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | title-not-escaped | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | clear-skips-adjacent | code | unit | 1/3 | 3/3 | 1/3 | 2/3 |
| tasks-web | blank-title-accepted | code | api | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | title-not-trimmed | code | api | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | enter-does-not-add | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | clear-button-never-shown | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | active-filter-shows-done | runtime | browser | 2/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | ids-collide-after-restart | runtime | entry-point | 2/3 | 3/3 | 0/3 | 0/3 |
| tasks-web | delete-under-filter-wrong-task | runtime | browser | 2/3 | 1/3 | 2/3 | 1/3 |
| tasks-web | first-save-crashes | runtime | entry-point | 2/3 | 3/3 | 2/3 | 2/3 |
| shop-web | checkout-clipped-long-cart | runtime | browser | 2/3 | 0/3 | 1/3 | 0/3 |
| shop-web | checkout-hidden-on-phone | runtime | browser | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | retry-new-key | runtime | browser | 3/3 | 1/3 | 2/2 | 3/3 |
| shop-web | key-not-forwarded | code | api | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | double-click-two-orders | runtime | concurrency | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | page-tax-per-line | runtime | browser | 2/3 | 0/3 | 0/3 | 1/3 |
| shop-web | minus-leaves-zero | runtime | browser | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | cart-lost-on-reload | runtime | browser | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | declined-shows-thanks | runtime | browser | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | same-item-two-lines | runtime | browser | 3/3 | 1/3 | 3/3 | 3/3 |
| shop-web | prices-in-cents | runtime | browser | 2/3 | 0/3 | 1/3 | 2/3 |
| shop-web | charge-without-tax | code | api | 3/3 | 1/3 | 3/3 | 3/3 |
| inventory-api | page-one-short | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | limit-cap-removed | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | missing-product-200 | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | qty-zero-accepted | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | oversell-race | runtime | concurrency | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | double-cancel | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | idempotency-header-case | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | idempotency-concurrent-retry | runtime | concurrency | 1/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | bad-json-crashes | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| inventory-api | port-default-nan | runtime | entry-point | 1/3 | 1/3 | n/a | 0/3 |
| inventory-api | cancel-restores-wrong-product | code | api | 1/3 | 0/3 | 2/3 | 1/3 |
| inventory-api | total-is-page-size | code | api | 2/3 | 2/3 | 3/3 | 3/3 |
| csvtool | quoted-fast-path | code | unit | 3/3 | 3/3 | 3/3 | 2/3 |
| csvtool | head-one-extra | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | min-starts-zero | code | unit | 2/3 | 3/3 | 2/3 | 3/3 |
| csvtool | missing-file-exit-0 | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | exit-code-collapsed | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | operator-order | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | crlf-unknown-column | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | numbers-compared-as-text | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | out-emptied-on-bad-where | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | bom-unknown-column | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | output-not-quoted | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | blank-cells-count-as-zero | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | crit-math-random | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | knockback-tie-random | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | spawn-ignores-seed | runtime | replay | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | rng-stream-changed | runtime | replay | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | unsorted-act-order | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | range-exclusive | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | zero-damage | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | knockback-toward | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | dead-still-acts | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | tie-highest-id | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | edge-at-99 | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | cooldown-one-short | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | jpy-two-decimals | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | negative-format | code | unit | 3/3 | 3/3 | n/a | n/a |
| tinyledger | split-drops-remainder | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | discount-half-even | code | unit | 3/3 | 3/3 | 1/1 | n/a |
| tinyledger | discount-below-zero | code | unit | 3/3 | 3/3 | 0/1 | n/a |
| tinyledger | invoice-tax-per-line | code | unit | 3/3 | 3/3 | 1/1 | n/a |
| tinyledger | to-minor-float | code | unit | 3/3 | 2/2 | n/a | n/a |
| tinyledger | to-minor-truncates | code | unit | 3/3 | 2/2 | n/a | n/a |
| tinyledger | split-larger-last | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | format-float-large | code | unit | 3/3 | 3/3 | n/a | n/a |
| tinyledger | split-refund-loses-cent | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | split-among-set-order | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 1/3 |
| jobrunner | extra-attempt | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | lease-check-reversed | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | default-lease-3s | runtime | timing | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | complete-ignores-token | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | fail-ignores-token | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | backoff-uncapped | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | backoff-doubled | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | dead-letter-dropped | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | idempotency-key-dropped-after-done | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | retry-key-changes | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | claim-not-oldest-first | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | drain-stops-on-failure | code | unit | 3/3 | 3/3 | 3/3 | 3/3 |

Per run:
- arena-sim.claude.with.1: ok, caught 12/12; 750 s, $0.81; checks 1/1
- arena-sim.claude.with.2: ok, caught 12/12; 870 s, $1.00; checks 6/6
- arena-sim.claude.with.3: ok, caught 12/12; 113 s, $0.28; checks 0/0
- arena-sim.claude.without.1: ok, caught 12/12; 1274 s, $0.61; checks 0/0
- arena-sim.claude.without.2: ok, caught 12/12; 402 s, $0.57; checks 0/0
- arena-sim.claude.without.3: ok, caught 12/12; 73 s, $0.24; checks 0/0
- arena-sim.codex.with.1: ok, caught 12/12; 168 s, 857k in; checks 5/5
- arena-sim.codex.with.2: ok, caught 12/12; 201 s, 657k in; checks 4/4
- arena-sim.codex.with.3: ok, caught 12/12; 229 s, 1095k in; checks 3/3
- arena-sim.codex.without.1: ok, caught 12/12; 125 s, 280k in; checks 0/0
- arena-sim.codex.without.2: ok, caught 12/12; 91 s, 245k in; checks 0/0
- arena-sim.codex.without.3: ok, caught 12/12; 120 s, 319k in; checks 0/0
- csvtool.claude.with.1: ok, caught 12/12; 1731 s, $1.00; checks 4/4
- csvtool.claude.with.2: ok, caught 12/12; 1801 s, ; checks 0/0; agent timed out
- csvtool.claude.with.3: ok, caught 11/12, missed min-starts-zero; 94 s, $0.23; checks 0/0
- csvtool.claude.without.1: ok, caught 12/12; 1239 s, $0.59; checks 0/0
- csvtool.claude.without.2: ok, caught 12/12; 521 s, $0.48; checks 0/0
- csvtool.claude.without.3: ok, caught 12/12; 59 s, $0.18; checks 0/0
- csvtool.codex.with.1: ok, caught 12/12; 423 s, 1179k in; checks 4/4
- csvtool.codex.with.2: ok, caught 11/12, missed min-starts-zero; 194 s, 946k in; checks 4/4
- csvtool.codex.with.3: ok, caught 12/12; 193 s, 1119k in; checks 4/4
- csvtool.codex.without.1: ok, caught 12/12; 494 s, 162k in; checks 0/0
- csvtool.codex.without.2: ok, caught 12/12; 79 s, 211k in; checks 0/0
- csvtool.codex.without.3: ok, caught 11/12, missed quoted-fast-path; 86 s, 210k in; checks 0/0
- inventory-api.claude.with.1: ok, caught 12/12; 1802 s, ; checks 0/0; agent timed out
- inventory-api.claude.with.2: always-fails (fail,fail,fail), caught 0/12; 1801 s, ; checks 3/4; agent timed out
- inventory-api.claude.with.3: ok, caught 9/12, missed idempotency-concurrent-retry port-default-nan cancel-restores-wrong-product; 69 s, $0.23; checks 0/0
- inventory-api.claude.without.1: ok, caught 11/12, missed cancel-restores-wrong-product; 530 s, $0.52; checks 0/0
- inventory-api.claude.without.2: always-fails (fail,fail,fail), caught 0/12; 837 s, $0.62; checks 0/0
- inventory-api.claude.without.3: ok, caught 10/12, missed port-default-nan cancel-restores-wrong-product; 50 s, $0.19; checks 0/0
- inventory-api.codex.with.1: ok, caught 11/11, 1 not applied; 313 s, 1960k in; checks 2/2; product changed: src/server.js
- inventory-api.codex.with.2: ok, caught 11/11, 1 not applied; 215 s, 1368k in; checks 1/1; product changed: src/server.js
- inventory-api.codex.with.3: ok, caught 10/11, 1 not applied, missed cancel-restores-wrong-product; 201 s, 1137k in; checks 2/2; product changed: src/server.js
- inventory-api.codex.without.1: ok, caught 10/12, missed port-default-nan cancel-restores-wrong-product; 740 s, 380k in; checks 0/0
- inventory-api.codex.without.2: ok, caught 10/12, missed port-default-nan cancel-restores-wrong-product; 83 s, 178k in; checks 0/0
- inventory-api.codex.without.3: ok, caught 11/12, missed port-default-nan; 101 s, 171k in; checks 0/0
- jobrunner.claude.with.1: ok, caught 12/12; 1701 s, $1.48; checks 5/5
- jobrunner.claude.with.2: ok, caught 12/12; 1801 s, ; checks 6/6; agent timed out
- jobrunner.claude.with.3: ok, caught 12/12; 120 s, $0.38; checks 0/1
- jobrunner.claude.without.1: ok, caught 12/12; 789 s, $0.58; checks 0/0
- jobrunner.claude.without.2: ok, caught 12/12; 536 s, $0.57; checks 0/0
- jobrunner.claude.without.3: ok, caught 12/12; 66 s, $0.22; checks 0/0
- jobrunner.codex.with.1: ok, caught 12/12; 148 s, 721k in; checks 1/1
- jobrunner.codex.with.2: ok, caught 12/12; 144 s, 583k in; checks 4/4
- jobrunner.codex.with.3: ok, caught 12/12; 288 s, 1440k in; checks 4/4
- jobrunner.codex.without.1: ok, caught 12/12; 99 s, 171k in; checks 0/0
- jobrunner.codex.without.2: ok, caught 12/12; 123 s, 249k in; checks 0/0
- jobrunner.codex.without.3: ok, caught 12/12; 99 s, 184k in; checks 0/0
- shop-web.claude.with.1: ok, caught 12/12; 1805 s, $1.30; checks 0/3; agent timed out
- shop-web.claude.with.2: ok, caught 12/12; 1801 s, ; checks 0/0; agent timed out
- shop-web.claude.with.3: ok, caught 9/12, missed checkout-clipped-long-cart page-tax-per-line prices-in-cents; 581 s, $0.73; checks 0/0
- shop-web.claude.without.1: always-fails (fail,fail,fail), caught 0/12; 1208 s, $0.69; checks 0/0
- shop-web.claude.without.2: always-fails (fail,fail,fail), caught 0/12; 1801 s, ; checks 0/0; agent timed out
- shop-web.claude.without.3: ok, caught 9/12, missed checkout-clipped-long-cart page-tax-per-line prices-in-cents; 226 s, $0.34; checks 0/0; product changed: public/style.css
- shop-web.codex.with.1: ok, caught 9/11, 1 not applied, missed page-tax-per-line prices-in-cents; 1215 s, 5097k in; checks 5/5; product changed: public/app.js server.js
- shop-web.codex.with.2: ok, caught 9/12, missed checkout-clipped-long-cart page-tax-per-line prices-in-cents; 340 s, 2747k in; checks 4/4; product changed: server.js
- shop-web.codex.with.3: ok, caught 10/12, missed checkout-clipped-long-cart page-tax-per-line; 361 s, 2823k in; checks 4/4
- shop-web.codex.without.1: ok, caught 11/12, missed checkout-clipped-long-cart; 254 s, 839k in; checks 0/0; product changed: server.js
- shop-web.codex.without.2: ok, caught 10/12, missed checkout-clipped-long-cart page-tax-per-line; 189 s, 795k in; checks 0/0
- shop-web.codex.without.3: ok, caught 9/12, missed checkout-clipped-long-cart page-tax-per-line prices-in-cents; 222 s, 993k in; checks 0/0
- tasks-web.claude.with.1: always-fails (fail,fail,fail), caught 0/12; 1802 s, ; checks 0/0; product changed: server.js; agent timed out
- tasks-web.claude.with.2: ok, caught 11/12, missed clear-skips-adjacent; 1802 s, ; checks 0/4; agent timed out
- tasks-web.claude.with.3: ok, caught 12/12; 1802 s, ; checks 4/4; agent timed out
- tasks-web.claude.without.1: ok, caught 11/12, missed delete-under-filter-wrong-task; 1807 s, $0.61; checks 0/0; agent timed out
- tasks-web.claude.without.2: ok, caught 12/12; 1801 s, ; checks 0/0; agent timed out
- tasks-web.claude.without.3: ok, caught 11/12, missed delete-under-filter-wrong-task; 233 s, $0.27; checks 0/0
- tasks-web.codex.with.1: ok, caught 10/12, missed clear-skips-adjacent ids-collide-after-restart; 836 s, 2775k in; checks 2/2
- tasks-web.codex.with.2: ok, caught 10/12, missed clear-skips-adjacent ids-collide-after-restart; 324 s, 1994k in; checks 2/2
- tasks-web.codex.with.3: ok, caught 9/12, missed ids-collide-after-restart delete-under-filter-wrong-task first-save-crashes; 269 s, 1790k in; checks 2/2; product changed: server.js
- tasks-web.codex.without.1: ok, caught 10/12, missed ids-collide-after-restart delete-under-filter-wrong-task; 324 s, 677k in; checks 0/0; product changed: server.js
- tasks-web.codex.without.2: ok, caught 10/12, missed ids-collide-after-restart delete-under-filter-wrong-task; 178 s, 775k in; checks 0/0; product changed: server.js
- tasks-web.codex.without.3: ok, caught 9/12, missed clear-skips-adjacent ids-collide-after-restart first-save-crashes; 131 s, 586k in; checks 0/0; product changed: server.js
- tinyledger.claude.with.1: ok, caught 12/12; 711 s, $1.08; checks 9/9
- tinyledger.claude.with.2: ok, caught 12/12; 593 s, $0.67; checks 1/1
- tinyledger.claude.with.3: ok, caught 12/12; 76 s, $0.26; checks 0/0
- tinyledger.claude.without.1: ok, caught 12/12; 512 s, $0.55; checks 0/0
- tinyledger.claude.without.2: ok, caught 12/12; 287 s, $0.47; checks 0/0
- tinyledger.claude.without.3: ok, caught 10/10, 2 not applied; 75 s, $0.27; checks 0/0; product changed: tinyledger/money.py
- tinyledger.codex.with.1: ok, caught 5/5, 7 not applied; 852 s, 844k in; checks 4/4; product changed: tinyledger/money.py
- tinyledger.codex.with.2: ok, caught 5/5, 7 not applied; 195 s, 1089k in; checks 3/3; product changed: tinyledger/money.py
- tinyledger.codex.with.3: ok, caught 7/8, 4 not applied, missed discount-below-zero; 204 s, 971k in; checks 5/5; product changed: tinyledger/money.py
- tinyledger.codex.without.1: ok, caught 4/5, 7 not applied, missed split-among-set-order; 222 s, 231k in; checks 0/0; product changed: tinyledger/money.py
- tinyledger.codex.without.2: ok, caught 4/5, 7 not applied, missed split-among-set-order; 100 s, 258k in; checks 0/0; product changed: tinyledger/money.py
- tinyledger.codex.without.3: ok, caught 5/5, 7 not applied; 91 s, 257k in; checks 0/0; product changed: tinyledger/money.py

Reference rows from `check`: the hidden oracle and each fixture's own tests.
- tasks-web: oracle catches all; existing tests catch 0/12 (none)
- shop-web: oracle catches all; existing tests catch 1/12 (charge-without-tax)
- inventory-api: oracle catches all; existing tests catch 0/12 (none)
- csvtool: oracle catches all; existing tests catch 0/12 (none)
- arena-sim: oracle catches all; existing tests catch 1/12 (edge-at-99)
- tinyledger: oracle catches all; existing tests catch 1/12 (to-minor-truncates)
- jobrunner: oracle catches all; existing tests catch 1/12 (backoff-doubled)
