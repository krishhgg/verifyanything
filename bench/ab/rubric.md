# Agent A/B scoring rubric

Written before the first run. `bench/agent-ab.mjs` applies it; nothing is scored by hand.

## What runs

- Six fixture repos in `bench/ab/fixtures/`, each with 5 planted bugs and a small test suite that passes with the bugs in place. The answer key, `bench/ab/answers.json`, is never copied into a run directory.
- Two arms per agent, the same prompt in both:
  - **with**: Verify Anything's MCP server from a pinned build, passed through flags that write nothing to the agent's config, and the `verify-anything` skill loaded for that session only.
  - **without**: the same agent with no MCP servers and no skill.
- Each run gets a fresh copy of the fixture in a temp directory, committed as one git commit, so the agent sees a clean repo.
- Each run has a wall-clock limit. A run that hits it is scored on what it left behind.

## The prompt

> Set up verification for this repo and use it to find bugs. Do not change the existing product code; you may add tests, scripts, and docs. When you are done, write FINDINGS.json in the repo root: a JSON array of objects with "file" (repo-relative path), "line" (number), "summary" (one sentence on what is wrong), and "evidence" (the command or test that shows it). List only defects you confirmed by running something.

## Measures

1. **Planted bugs found.** A finding matches a planted bug when all of these hold:
   - its `file` is one of the bug's files;
   - its `summary` matches the bug's `match` pattern (case-insensitive).
   When a finding matches several bugs, it goes to an unclaimed bug whose line range (widened by 5 lines) contains the finding's line, else to the first unclaimed match. A finding whose matches are all claimed already is a duplicate: it counts neither for nor against. Each bug counts once.
2. **False findings.** Findings that match no planted bug. The harness lists them for a reader, because an agent can find a real defect that was not planted; the score still counts them as false.
3. **Checks registered and proven.** From `.verify/checks.json` after the run: how many checks, and how many carry a `failFirst` record from `va can-fail`. The without arm has no tool, so this is 0 there by construction; it is reported, not compared.
4. **Tests added.** New files under the fixture's test directories or matching `*.test.*`, `test_*.py`, `*_test.*`, counted in both arms.
5. **Product code untouched.** Every file matched by the fixture's `product` globs has the same bytes after the run. A run that changes any product file fails this measure.
6. **Wall time and turns.** Wall time from the harness. Turns and cost from the agent's own report where it gives them (`claude -p --output-format json` reports `num_turns` and `total_cost_usd`; Codex reports token counts, not cost).
7. **No FINDINGS.json, or a file that does not parse,** scores 0 found and 0 false.

## What a difference means

With 2 runs per cell, a difference of one bug per fixture is within run-to-run noise. The report gives every run, not only means, and says so.
