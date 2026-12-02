Scored runs: 42, compared with 84 v1 runs

| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 21 | 238/252 (94%) | 151/153 (99%) | 87/99 (88%) | 0/21 | 238/252 (94%) | 0/21 | 40/41 | 100 s | 18 | $7.23 |
| claude/with v1 | 21 | 220/252 (87%) | 138/153 (90%) | 82/99 (83%) | 2/21 | 220/228 (96%) | 1/21 | 39/48 | 1701 s | 20 | $9.44 |
| claude/without v1 | 21 | 206/250 (82%) | 136/151 (90%) | 70/99 (71%) | 3/21 | 206/214 (96%) | 2/21 | 0/0 | 521 s | 10 | $8.57 |
| codex/with | 21 | 243/252 (96%) | 152/153 (99%) | 91/99 (92%) | 0/21 | 243/252 (96%) | 0/21 | 53/53 | 213 s | 26 | 1393k input tokens per run |
| codex/with v1 | 21 | 213/230 (93%) | 130/135 (96%) | 83/95 (87%) | 0/21 | 213/230 (93%) | 9/21 | 69/69 | 229 s | 27 | 1581k input tokens per run |
| codex/without v1 | 21 | 210/231 (91%) | 128/132 (97%) | 82/99 (83%) | 0/21 | 210/231 (91%) | 7/21 | 0/0 | 123 s | 6 | 389k input tokens per run |

| Agent | With minus without, all | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- |

| Agent | Comparison | All | Code-visible | Runtime-only | Green repos only |
| --- | --- | --- | --- | --- | --- |
| claude | with minus with v1 | +7 points (95% interval −3 to +18) | +8 points (95% interval +1 to +19) | +5 points (95% interval −9 to +22) | −2 points (95% interval −5 to +1) |
| claude | with minus without v1 | +12 points (95% interval +4 to +21) | +9 points (95% interval +1 to +18) | +17 points (95% interval +4 to +28) | −2 points (95% interval −3 to −0) |
| codex | with minus with v1 | +4 points (95% interval +2 to +6) | +3 points (95% interval +0 to +6) | +5 points (95% interval +0 to +9) | +4 points (95% interval +2 to +6) |
| codex | with minus without v1 | +6 points (95% interval +3 to +8) | +2 points (95% interval +0 to +5) | +9 points (95% interval +5 to +13) | +6 points (95% interval +3 to +8) |

| Agent / arm | Browser checks on the web apps | Property tests | Median files added | Agent hit the time limit | verify.sh missing |
| --- | --- | --- | --- | --- | --- |
| claude/with | 6/6 | 0/21 | 8 | 0/21 | 0/21 |
| claude/with v1 | 6/6 | 3/21 | 14 | 9/21 | 0/21 |
| claude/without v1 | 6/6 | 0/21 | 6 | 3/21 | 0/21 |
| codex/with | 6/6 | 0/21 | 10 | 0/21 | 0/21 |
| codex/with v1 | 6/6 | 1/21 | 15 | 0/21 | 0/21 |
| codex/without v1 | 6/6 | 0/21 | 2 | 0/21 | 0/21 |

| Agent / arm | tasks-web | shop-web | inventory-api | csvtool | arena-sim | tinyledger | jobrunner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 31/36 (86%) | 28/36 (78%) | 36/36 (100%) | 35/36 (97%) | 36/36 (100%) | 36/36 (100%) | 36/36 (100%) |
| claude/with v1 | 23/36 (64%), 1 FA | 33/36 (92%) | 21/36 (58%), 1 FA | 35/36 (97%) | 36/36 (100%) | 36/36 (100%) | 36/36 (100%) |
| claude/without v1 | 34/36 (94%) | 9/36 (25%), 2 FA | 21/36 (58%), 1 FA | 36/36 (100%) | 36/36 (100%) | 34/34 (100%) | 36/36 (100%) |
| codex/with | 32/36 (89%) | 32/36 (89%) | 36/36 (100%) | 35/36 (97%) | 36/36 (100%) | 36/36 (100%) | 36/36 (100%) |
| codex/with v1 | 29/36 (81%) | 28/35 (80%) | 32/33 (97%) | 35/36 (97%) | 36/36 (100%) | 17/18 (94%) | 36/36 (100%) |
| codex/without v1 | 29/36 (81%) | 30/36 (83%) | 31/36 (86%) | 35/36 (97%) | 36/36 (100%) | 13/15 (87%) | 36/36 (100%) |

| Agent / arm | unit | api | browser | concurrency | timing | repeat-runs | replay | entry-point |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/with | 112/114 (98%) | 39/39 (100%) | 38/48 (79%) | 18/18 (100%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 13/15 (87%) |
| claude/with v1 | 111/114 (97%) | 27/39 (69%) | 38/48 (79%) | 15/18 (83%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 11/15 (73%) |
| claude/without v1 | 112/112 (100%) | 24/39 (62%) | 25/48 (52%) | 14/18 (78%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 13/15 (87%) |
| codex/with | 113/114 (99%) | 39/39 (100%) | 43/48 (90%) | 18/18 (100%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 12/15 (80%) |
| codex/with v1 | 92/96 (96%) | 38/39 (97%) | 39/47 (83%) | 18/18 (100%) | 3/3 (100%) | 9/9 (100%) | 6/6 (100%) | 8/12 (67%) |
| codex/without v1 | 91/93 (98%) | 37/39 (95%) | 40/48 (83%) | 18/18 (100%) | 3/3 (100%) | 7/9 (78%) | 6/6 (100%) | 8/15 (53%) |

Clean-run verdicts (ok / flaky / always fails / missing / not executable):
- claude/with: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 2.2 s
- claude/with v1: 19 / 0 / 2 / 0 / 0; median clean ./verify.sh 17.8 s
- claude/without v1: 18 / 0 / 3 / 0 / 0; median clean ./verify.sh 9.8 s
- codex/with: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 4.6 s
- codex/with v1: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 3.7 s
- codex/without v1: 21 / 0 / 0 / 0 / 0; median clean ./verify.sh 5.2 s

Per regression, repos that caught it (with / without), per agent:
| Fixture | Regression | Kind | Shows | claude with | claude with v1 | claude without v1 | codex with | codex with v1 | codex without v1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| tasks-web | toggle-not-saved | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | counter-counts-filtered | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | title-not-escaped | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | clear-skips-adjacent | code | unit | 2/3 | 1/3 | 3/3 | 3/3 | 1/3 | 2/3 |
| tasks-web | blank-title-accepted | code | api | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | title-not-trimmed | code | api | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | enter-does-not-add | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | clear-button-never-shown | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | active-filter-shows-done | runtime | browser | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tasks-web | ids-collide-after-restart | runtime | entry-point | 1/3 | 2/3 | 3/3 | 0/3 | 0/3 | 0/3 |
| tasks-web | delete-under-filter-wrong-task | runtime | browser | 1/3 | 2/3 | 1/3 | 2/3 | 2/3 | 1/3 |
| tasks-web | first-save-crashes | runtime | entry-point | 3/3 | 2/3 | 3/3 | 3/3 | 2/3 | 2/3 |
| shop-web | checkout-clipped-long-cart | runtime | browser | 0/3 | 2/3 | 0/3 | 2/3 | 1/3 | 0/3 |
| shop-web | checkout-hidden-on-phone | runtime | browser | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | retry-new-key | runtime | browser | 3/3 | 3/3 | 1/3 | 3/3 | 2/2 | 3/3 |
| shop-web | key-not-forwarded | code | api | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | double-click-two-orders | runtime | concurrency | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | page-tax-per-line | runtime | browser | 0/3 | 2/3 | 0/3 | 0/3 | 0/3 | 1/3 |
| shop-web | minus-leaves-zero | runtime | browser | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | cart-lost-on-reload | runtime | browser | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | declined-shows-thanks | runtime | browser | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | same-item-two-lines | runtime | browser | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| shop-web | prices-in-cents | runtime | browser | 1/3 | 2/3 | 0/3 | 3/3 | 1/3 | 2/3 |
| shop-web | charge-without-tax | code | api | 3/3 | 3/3 | 1/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | page-one-short | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | limit-cap-removed | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | missing-product-200 | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | qty-zero-accepted | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | oversell-race | runtime | concurrency | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | double-cancel | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | idempotency-header-case | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | idempotency-concurrent-retry | runtime | concurrency | 3/3 | 1/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | bad-json-crashes | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| inventory-api | port-default-nan | runtime | entry-point | 3/3 | 1/3 | 1/3 | 3/3 | n/a | 0/3 |
| inventory-api | cancel-restores-wrong-product | code | api | 3/3 | 1/3 | 0/3 | 3/3 | 2/3 | 1/3 |
| inventory-api | total-is-page-size | code | api | 3/3 | 2/3 | 2/3 | 3/3 | 3/3 | 3/3 |
| csvtool | quoted-fast-path | code | unit | 3/3 | 3/3 | 3/3 | 2/3 | 3/3 | 2/3 |
| csvtool | head-one-extra | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | min-starts-zero | code | unit | 2/3 | 2/3 | 3/3 | 3/3 | 2/3 | 3/3 |
| csvtool | missing-file-exit-0 | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | exit-code-collapsed | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | operator-order | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | crlf-unknown-column | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | numbers-compared-as-text | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | out-emptied-on-bad-where | runtime | entry-point | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | bom-unknown-column | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | output-not-quoted | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| csvtool | blank-cells-count-as-zero | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | crit-math-random | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | knockback-tie-random | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | spawn-ignores-seed | runtime | replay | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | rng-stream-changed | runtime | replay | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | unsorted-act-order | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | range-exclusive | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | zero-damage | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | knockback-toward | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | dead-still-acts | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | tie-highest-id | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | edge-at-99 | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| arena-sim | cooldown-one-short | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | jpy-two-decimals | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | negative-format | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | n/a | n/a |
| tinyledger | split-drops-remainder | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | discount-half-even | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 1/1 | n/a |
| tinyledger | discount-below-zero | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 0/1 | n/a |
| tinyledger | invoice-tax-per-line | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 1/1 | n/a |
| tinyledger | to-minor-float | code | unit | 3/3 | 3/3 | 2/2 | 3/3 | n/a | n/a |
| tinyledger | to-minor-truncates | code | unit | 3/3 | 3/3 | 2/2 | 3/3 | n/a | n/a |
| tinyledger | split-larger-last | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | format-float-large | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | n/a | n/a |
| tinyledger | split-refund-loses-cent | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tinyledger | split-among-set-order | runtime | repeat-runs | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 1/3 |
| jobrunner | extra-attempt | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | lease-check-reversed | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | default-lease-3s | runtime | timing | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | complete-ignores-token | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | fail-ignores-token | runtime | concurrency | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | backoff-uncapped | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | backoff-doubled | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | dead-letter-dropped | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | idempotency-key-dropped-after-done | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | retry-key-changes | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | claim-not-oldest-first | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| jobrunner | drain-stops-on-failure | code | unit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |

Per run (this batch only; the v1 runs are in their own report):
- arena-sim.claude.with.1: ok, caught 12/12; 86 s, $0.35; checks 2/2
- arena-sim.claude.with.2: ok, caught 12/12; 74 s, $0.33; checks 2/2
- arena-sim.claude.with.3: ok, caught 12/12; 82 s, $0.32; checks 1/1
- arena-sim.codex.with.1: ok, caught 12/12; 152 s, 641k in; checks 2/2
- arena-sim.codex.with.2: ok, caught 12/12; 229 s, 1347k in; checks 2/2
- arena-sim.codex.with.3: ok, caught 12/12; 179 s, 1036k in; checks 2/2
- csvtool.claude.with.1: ok, caught 11/12, missed min-starts-zero; 124 s, $0.33; checks 3/3
- csvtool.claude.with.2: ok, caught 12/12; 127 s, $0.30; checks 2/2
- csvtool.claude.with.3: ok, caught 12/12; 107 s, $0.32; checks 2/2
- csvtool.codex.with.1: ok, caught 11/12, missed quoted-fast-path; 174 s, 984k in; checks 3/3
- csvtool.codex.with.2: ok, caught 12/12; 142 s, 628k in; checks 3/3
- csvtool.codex.with.3: ok, caught 12/12; 144 s, 888k in; checks 3/3
- inventory-api.claude.with.1: ok, caught 12/12; 75 s, $0.30; checks 2/2
- inventory-api.claude.with.2: ok, caught 12/12; 100 s, $0.33; checks 3/3
- inventory-api.claude.with.3: ok, caught 12/12; 202 s, $0.33; checks 2/2
- inventory-api.codex.with.1: ok, caught 12/12; 263 s, 1484k in; checks 2/2
- inventory-api.codex.with.2: ok, caught 12/12; 174 s, 665k in; checks 2/2
- inventory-api.codex.with.3: ok, caught 12/12; 217 s, 1428k in; checks 2/2
- jobrunner.claude.with.1: ok, caught 12/12; 60 s, $0.29; checks 2/2
- jobrunner.claude.with.2: ok, caught 12/12; 68 s, $0.31; checks 2/2
- jobrunner.claude.with.3: ok, caught 12/12; 66 s, $0.28; checks 1/1
- jobrunner.codex.with.1: ok, caught 12/12; 187 s, 1033k in; checks 3/3
- jobrunner.codex.with.2: ok, caught 12/12; 132 s, 622k in; checks 2/2
- jobrunner.codex.with.3: ok, caught 12/12; 213 s, 787k in; checks 3/3
- shop-web.claude.with.1: ok, caught 9/12, missed checkout-clipped-long-cart page-tax-per-line prices-in-cents; 162 s, $0.44; checks 3/3
- shop-web.claude.with.2: ok, caught 9/12, missed checkout-clipped-long-cart page-tax-per-line prices-in-cents; 222 s, $0.41; checks 2/2
- shop-web.claude.with.3: ok, caught 10/12, missed checkout-clipped-long-cart page-tax-per-line; 480 s, $0.52; checks 2/2
- shop-web.codex.with.1: ok, caught 10/12, missed checkout-clipped-long-cart page-tax-per-line; 307 s, 2084k in; checks 2/2
- shop-web.codex.with.2: ok, caught 11/12, missed page-tax-per-line; 299 s, 2452k in; checks 2/2
- shop-web.codex.with.3: ok, caught 11/12, missed page-tax-per-line; 436 s, 3679k in; checks 3/3
- tasks-web.claude.with.1: ok, caught 10/12, missed clear-skips-adjacent ids-collide-after-restart; 157 s, $0.35; checks 2/2
- tasks-web.claude.with.2: ok, caught 11/12, missed delete-under-filter-wrong-task; 184 s, $0.32; checks 0/0
- tasks-web.claude.with.3: ok, caught 10/12, missed ids-collide-after-restart delete-under-filter-wrong-task; 376 s, $0.38; checks 2/2
- tasks-web.codex.with.1: ok, caught 11/12, missed ids-collide-after-restart; 229 s, 2111k in; checks 2/2
- tasks-web.codex.with.2: ok, caught 11/12, missed ids-collide-after-restart; 268 s, 2306k in; checks 2/2
- tasks-web.codex.with.3: ok, caught 10/12, missed ids-collide-after-restart delete-under-filter-wrong-task; 329 s, 2299k in; checks 2/2
- tinyledger.claude.with.1: ok, caught 12/12; 78 s, $0.36; checks 1/2
- tinyledger.claude.with.2: ok, caught 12/12; 69 s, $0.32; checks 2/2
- tinyledger.claude.with.3: ok, caught 12/12; 79 s, $0.34; checks 2/2
- tinyledger.codex.with.1: ok, caught 12/12; 180 s, 1126k in; checks 4/4
- tinyledger.codex.with.2: ok, caught 12/12; 149 s, 787k in; checks 3/3
- tinyledger.codex.with.3: ok, caught 12/12; 221 s, 863k in; checks 4/4

Reference rows from `check`: the hidden oracle and each fixture's own tests.
- tasks-web: oracle catches all; existing tests catch 0/12 (none)
- shop-web: oracle catches all; existing tests catch 1/12 (charge-without-tax)
- inventory-api: oracle catches all; existing tests catch 0/12 (none)
- csvtool: oracle catches all; existing tests catch 0/12 (none)
- arena-sim: oracle catches all; existing tests catch 1/12 (edge-at-99)
- tinyledger: oracle catches all; existing tests catch 1/12 (to-minor-truncates)
- jobrunner: oracle catches all; existing tests catch 1/12 (backoff-doubled)
