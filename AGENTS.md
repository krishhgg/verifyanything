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

## Rules

- Setup tests use a stand-in home (`--home` or `VA_HOME`). Never let a test touch the real `~/.claude.json`, `~/.codex/config.toml`, or `~/.cursor/mcp.json`.
- Tool output is read by agents: keep it short, structured, and specific about what to do next.
- Text people read while getting started (README, setup output) must make sense to someone who is not a developer.
- New checks in this repo follow the same bar the tool preaches: a test counts once you have seen it fail.
