# Repository guidelines

Verify Anything is a local CLI and MCP server (`src/`) plus a bundled agent skill (`skill/verify-anything/`). The CLI and MCP adapters call the same functions in `src/core/`; keep behavior in core and keep the adapters thin.

## Layout

- `src/core/survey.ts`: static repo survey. Every claim carries the file that backs it; guesses are marked `inferred`.
- `src/core/plan.ts`: survey to lanes. Lane verdicts must cite evidence from the survey.
- `src/core/checks.ts`: `.verify/checks.json`, affected checks, drift.
- `src/core/canFail.ts`: fail-first runs. Any change here must keep the byte-for-byte restore, the lock file, and recovery after a killed run.
- `src/core/evidence.ts`, `src/core/report.ts`, `src/core/publish.ts`: evidence runs, the PR report, and pushing evidence without touching the working tree.
- `src/setup/clients.ts`: agent registration. Changes are additive, backed up, and shown before they are applied. Never overwrite an entry setup did not create unless the person passes `--force`.
- `skill/verify-anything/`: the method agents follow. Write it for an agent reading cold, mid-task.

## Commands

- `npm run build`: compile to `dist/`.
- `npm run typecheck`
- `npm test`: Vitest. The MCP and CLI tests build first and run the real binary against temporary git repos.

## Verification

Every PR carries proof that the change works. Use the `verify-anything` skill (and `.agents/skills/verify-verifyanything/SKILL.md` for live CLI, PTY, and MCP drives against throwaway fixtures).

- Run the repo gate: `./verify.sh` (typecheck, build, Vitest suite, packed-tarball e2e, verify-skill drive, skill link check, benchmark scorer tests, and `npm run formal` when Java or Docker is available). It calls project commands directly and never invokes `va`.
- Run only what a change touches: `va affected --run`.
- Check for stale or unproven checks: `va drift --strict`.
- Tracked verification files: `.verify/PLAN.md`, `.verify/PROMISES.md`, `.verify/checks.json`, and `.agents/skills/verify-verifyanything/`.
- Before opening or merging a PR, prove new or changed checks fail-first (`va can-fail`) and end the PR report (`va report --base main --close`) with what was not verified.

## Rules

- Setup tests use a stand-in home (`--home` or `VA_HOME`). Never let a test touch the real `~/.claude.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`, or `~/.gemini/settings.json`.
- Tool output is read by agents: keep it short, structured, and specific about what to do next.
- Text people read while getting started (README, setup output) must make sense to someone who is not a developer.
- New checks in this repo follow the same bar the tool preaches: a test counts once you have seen it fail.
- Coverage percentage is a hint, never a gate.
