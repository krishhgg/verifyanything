# Survey and plan

`va survey` reads a repo and reports what a user touches, how it runs, existing tests and verification, agent rule files, CI, and risky code. Every claim names the file behind it. `va plan` turns the survey into verification lanes, each with a verdict, a reason, tools, and steps, and `--write` saves `.verify/PLAN.md` and `.verify/plan.json`.

## Sub-features

- `survey-human` prints the survey as sections.
- `survey-json` prints every claim with its evidence; the MCP `survey_repo` tool returns a compact form, or everything with `detail: "full"`.
- `plan-human` prints one line per lane with its verdict and reason.
- `plan-write` saves `.verify/PLAN.md`, `.verify/plan.json`, and `.verify/.gitignore`.
- `plan-mcp` returns the plan from `plan_verification`, and writes the files with `write: true`.

## How to get to it (user POV)

- `va survey`, `va survey <repo>`, `va survey --json`.
- `va plan`, `va plan --write`, `va plan --json`.
- MCP `survey_repo` and `plan_verification`.

## Driving it with the CLI

Preconditions:

- A fresh root.

- **Survey.** `NO_COLOR=1 va survey --repo <root>/repo` starts with `leap  <root>/repo` and `5 files. JavaScript 2. Package manager: npm.` It shows `primary library    package exports a module package.json`, the command `test      npm test`, `1 test files. node:test`, `no AGENTS.md or CLAUDE.md`, and under property-test candidates `src/calendar.js (function isLeapYear)`.
- **Evidence on claims.** `va survey --repo <root>/repo --json` has `surfaces[0].evidence[0].path` equal to `package.json`. Every claim with `kind: "inferred"` is a guess; the rest cite a file.
- **Plan.** `NO_COLOR=1 va plan --repo <root>/repo` says `leap looks like a library written mostly in JavaScript. Recommended lanes, in order: rules, property, reference.` with `recommended rules`, `present unit`, `recommended property` (tool `fast-check`), and `skip formal`.
- **Write.** `va plan --repo <root>/repo --write` prints `Full plan with steps and evidence: <root>/repo/.verify/PLAN.md` and then a `Next:` line. `PLAN.md`, `plan.json`, and `.verify/.gitignore` (listing `runs/` and `can-fail.lock`) exist, and `git -C <root>/repo status --short` shows only `?? .verify/`.
- **MCP.** `mcp-call.mjs call plan_verification '{"write": true}' --repo <root>/repo` returns JSON with `lanes[]`, each with `lane`, `verdict`, `why`, and `steps`, and writes the same files.
- **Proof.** Attach the survey and plan transcripts with `--feature survey-and-plan`.

## Gotchas

- The survey reads only committed and untracked, not ignored, files. A file listed in `.gitignore` does not count.
- On this repo itself the survey calls the primary surface `mcp` (the MCP SDK dependency and `src/mcp/server.ts`), with `cli` second and an `api` surface found only in benchmark fixtures. People use it as a CLI as often as through an agent; that ranking is not drift in this map.
- The plan's verdicts come from static signals. A `recommended` lane is a lead to check against the cited files, not a finding.
