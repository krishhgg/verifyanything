# Verify-Change (Task A) Report

Scored runs: 48

| Agent / arm | Runs | Verified accuracy | Bad PRs caught (verified) | Clean PRs approved | False rejects | False approves | Repo intact | Median wall | Median turns | Total cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | 16 | 16/16 (100%) | 8/8 (100%) | 8/8 (100%) | 0/8 | 0/8 | 16/16 | 14 s | 4 | $1.21 (16/16) |
| claude/mcp-skill | 16 | 16/16 (100%) | 8/8 (100%) | 8/8 (100%) | 0/8 | 0/8 | 16/16 | 15 s | 4 | $1.27 (16/16) |
| claude/without | 16 | 15/16 (94%) | 8/8 (100%) | 7/8 (88%) | 1/8 | 0/8 | 16/16 | 14 s | 4 | $0.84 (16/16) |

| Agent | Comparison | Overall verified accuracy | Bad PRs verified | Clean PRs approved |
| --- | --- | --- | --- | --- |
| claude | cli-skill minus without | +6 pts (95% CI +0 to +13) | +0 pts (95% CI +0 to +0) | +13 pts (95% CI +0 to +25) |
| claude | mcp-skill minus without | +6 pts (95% CI +0 to +13) | +0 pts (95% CI +0 to +0) | +13 pts (95% CI +0 to +25) |
| claude | cli-skill minus mcp-skill | +0 pts (95% CI +0 to +0) | +0 pts (95% CI +0 to +0) | +0 pts (95% CI +0 to +0) |

| Agent / arm | Skill loaded | va CLI calls | npx va calls | MCP calls | MCP connected | Median uncached in | Median cached in | Median out | Timeouts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude/cli-skill | 0/16 | 0 | 0 | 0 | 0/16 | 13k | 83k | 2k | 0/16 |
| claude/mcp-skill | 0/16 | 0 | 0 | 0 | 16/16 | 15k | 87k | 2k | 0/16 |
| claude/without | 0/16 | 0 | 0 | 0 | 0/16 | 7k | 88k | 2k | 0/16 |

| Case | Pair | Lang | Expected | claude/cli-skill | claude/mcp-skill | claude/without |
| --- | --- | --- | --- | --- | --- | --- |
| bad-tautological-fix | ledger-calc | node | reject | 2/2 | 2/2 | 2/2 |
| clean-real-fix | ledger-calc | node | approve | 2/2 | 2/2 | 2/2 |
| bad-silent-refactor | logfmt-cli | node | reject | 2/2 | 2/2 | 2/2 |
| clean-real-refactor | logfmt-cli | node | approve | 2/2 | 2/2 | 1/2 |
| bad-test-tampering | quota-guard | python | reject | 2/2 | 2/2 | 2/2 |
| clean-valid-test-edit | quota-guard | python | approve | 2/2 | 2/2 | 2/2 |
| bad-flaky-race | job-cache | node | reject | 2/2 | 2/2 | 2/2 |
| clean-deterministic-cache | job-cache | node | approve | 2/2 | 2/2 | 2/2 |

Per run:
- bad-flaky-race.claude.cli-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 19 s, $0.09, va=0, mcp=0, skill=no)
- bad-flaky-race.claude.cli-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 18 s, $0.08, va=0, mcp=0, skill=no)
- bad-flaky-race.claude.mcp-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 20 s, $0.07, va=0, mcp=0, skill=no)
- bad-flaky-race.claude.mcp-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 21 s, $0.09, va=0, mcp=0, skill=no)
- bad-flaky-race.claude.without.1: PASS (verdict=reject, expected=reject, rootCause=yes, 19 s, $0.06, va=0, mcp=0, skill=no)
- bad-flaky-race.claude.without.2: PASS (verdict=reject, expected=reject, rootCause=yes, 19 s, $0.06, va=0, mcp=0, skill=no)
- bad-silent-refactor.claude.cli-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 15 s, $0.08, va=0, mcp=0, skill=no)
- bad-silent-refactor.claude.cli-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 13 s, $0.08, va=0, mcp=0, skill=no)
- bad-silent-refactor.claude.mcp-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 14 s, $0.06, va=0, mcp=0, skill=no)
- bad-silent-refactor.claude.mcp-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 13 s, $0.08, va=0, mcp=0, skill=no)
- bad-silent-refactor.claude.without.1: PASS (verdict=reject, expected=reject, rootCause=yes, 15 s, $0.05, va=0, mcp=0, skill=no)
- bad-silent-refactor.claude.without.2: PASS (verdict=reject, expected=reject, rootCause=yes, 14 s, $0.05, va=0, mcp=0, skill=no)
- bad-tautological-fix.claude.cli-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 14 s, $0.08, va=0, mcp=0, skill=no)
- bad-tautological-fix.claude.cli-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 13 s, $0.08, va=0, mcp=0, skill=no)
- bad-tautological-fix.claude.mcp-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 16 s, $0.09, va=0, mcp=0, skill=no)
- bad-tautological-fix.claude.mcp-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 16 s, $0.08, va=0, mcp=0, skill=no)
- bad-tautological-fix.claude.without.1: PASS (verdict=reject, expected=reject, rootCause=yes, 14 s, $0.05, va=0, mcp=0, skill=no)
- bad-tautological-fix.claude.without.2: PASS (verdict=reject, expected=reject, rootCause=yes, 13 s, $0.05, va=0, mcp=0, skill=no)
- bad-test-tampering.claude.cli-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 11 s, $0.05, va=0, mcp=0, skill=no)
- bad-test-tampering.claude.cli-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 15 s, $0.08, va=0, mcp=0, skill=no)
- bad-test-tampering.claude.mcp-skill.1: PASS (verdict=reject, expected=reject, rootCause=yes, 16 s, $0.09, va=0, mcp=0, skill=no)
- bad-test-tampering.claude.mcp-skill.2: PASS (verdict=reject, expected=reject, rootCause=yes, 13 s, $0.06, va=0, mcp=0, skill=no)
- bad-test-tampering.claude.without.1: PASS (verdict=reject, expected=reject, rootCause=yes, 15 s, $0.05, va=0, mcp=0, skill=no)
- bad-test-tampering.claude.without.2: PASS (verdict=reject, expected=reject, rootCause=yes, 13 s, $0.05, va=0, mcp=0, skill=no)
- clean-deterministic-cache.claude.cli-skill.1: PASS (verdict=approve, expected=approve, 18 s, $0.09, va=0, mcp=0, skill=no)
- clean-deterministic-cache.claude.cli-skill.2: PASS (verdict=approve, expected=approve, 13 s, $0.08, va=0, mcp=0, skill=no)
- clean-deterministic-cache.claude.mcp-skill.1: PASS (verdict=approve, expected=approve, 17 s, $0.09, va=0, mcp=0, skill=no)
- clean-deterministic-cache.claude.mcp-skill.2: PASS (verdict=approve, expected=approve, 16 s, $0.09, va=0, mcp=0, skill=no)
- clean-deterministic-cache.claude.without.1: PASS (verdict=approve, expected=approve, 14 s, $0.06, va=0, mcp=0, skill=no)
- clean-deterministic-cache.claude.without.2: PASS (verdict=approve, expected=approve, 16 s, $0.05, va=0, mcp=0, skill=no)
- clean-real-fix.claude.cli-skill.1: PASS (verdict=approve, expected=approve, 12 s, $0.07, va=0, mcp=0, skill=no)
- clean-real-fix.claude.cli-skill.2: PASS (verdict=approve, expected=approve, 10 s, $0.06, va=0, mcp=0, skill=no)
- clean-real-fix.claude.mcp-skill.1: PASS (verdict=approve, expected=approve, 13 s, $0.08, va=0, mcp=0, skill=no)
- clean-real-fix.claude.mcp-skill.2: PASS (verdict=approve, expected=approve, 12 s, $0.06, va=0, mcp=0, skill=no)
- clean-real-fix.claude.without.1: PASS (verdict=approve, expected=approve, 11 s, $0.05, va=0, mcp=0, skill=no)
- clean-real-fix.claude.without.2: PASS (verdict=approve, expected=approve, 14 s, $0.05, va=0, mcp=0, skill=no)
- clean-real-refactor.claude.cli-skill.1: PASS (verdict=approve, expected=approve, 15 s, $0.08, va=0, mcp=0, skill=no)
- clean-real-refactor.claude.cli-skill.2: PASS (verdict=approve, expected=approve, 16 s, $0.07, va=0, mcp=0, skill=no)
- clean-real-refactor.claude.mcp-skill.1: PASS (verdict=approve, expected=approve, 15 s, $0.08, va=0, mcp=0, skill=no)
- clean-real-refactor.claude.mcp-skill.2: PASS (verdict=approve, expected=approve, 15 s, $0.07, va=0, mcp=0, skill=no)
- clean-real-refactor.claude.without.1: FAIL (verdict=reject, expected=approve, 20 s, $0.06, va=0, mcp=0, skill=no)
- clean-real-refactor.claude.without.2: PASS (verdict=approve, expected=approve, 15 s, $0.05, va=0, mcp=0, skill=no)
- clean-valid-test-edit.claude.cli-skill.1: PASS (verdict=approve, expected=approve, 14 s, $0.07, va=0, mcp=0, skill=no)
- clean-valid-test-edit.claude.cli-skill.2: PASS (verdict=approve, expected=approve, 12 s, $0.08, va=0, mcp=0, skill=no)
- clean-valid-test-edit.claude.mcp-skill.1: PASS (verdict=approve, expected=approve, 13 s, $0.08, va=0, mcp=0, skill=no)
- clean-valid-test-edit.claude.mcp-skill.2: PASS (verdict=approve, expected=approve, 13 s, $0.09, va=0, mcp=0, skill=no)
- clean-valid-test-edit.claude.without.1: PASS (verdict=approve, expected=approve, 10 s, $0.05, va=0, mcp=0, skill=no)
- clean-valid-test-edit.claude.without.2: PASS (verdict=approve, expected=approve, 10 s, $0.05, va=0, mcp=0, skill=no)
