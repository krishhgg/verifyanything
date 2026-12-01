# Verify Anything verification map

This map lists every feature a person or an agent can reach in Verify Anything, with a recipe for each. Read this index first, then open the file for the feature a change touches. For a broad sweep, drive the features top to bottom: later ones reuse the state earlier ones leave in the fixture.

## Baseline preconditions

- `npm run build` has run since the last change to `src/`, and `scripts/doctor.mjs` prints `healthy:`.
- A fresh root from `scripts/fixture.mjs`. Recipes write it as `<root>`.
- `<root>/repo` is on `main` at the fixture commit, `npm test` passes there, and `origin/main` points at the same commit.
- `<root>/home` holds the pre-existing configs listed in [SKILL.md](../SKILL.md#launch), and nothing from Verify Anything.

## Driving conventions

- `va` means `node <checkout>/dist/cli.js`. Run it with `NO_COLOR=1`.
- Commands aimed at the fixture pass `--repo <root>/repo`. Setup, uninstall, and doctor also pass `--home <root>/home` (or `VA_HOME`).
- Client CLIs that read configs back run with `HOME=<root>/home`.
- Interactive drives use `tmux -L <basename of root>`. Wait for prompt text before each key.
- Commit fixture changes with `git -C <root>/repo -c user.name=F -c user.email=f@example.com commit`, so nothing reads your global git identity.

## Proof

- Each feature's proof is a transcript: the commands, their output, their exit codes, and a second read of what they changed on disk.
- Record it with `va attach <file> --feature <id> --label ... --proves ...` from the checkout root, so it lands in this checkout's `.verify/runs/`.
- Report an entry point you could not reach with the command you tried and the precondition that was missing. Do not report it as verified through another entry point.

## Features

| Feature | File | Entry points | Scripted check |
| --- | --- | --- | --- |
| Connect agents | [setup.md](./setup.md) | `va setup` in a terminal, `va setup --client ... --yes`, `--dry-run`, `--json` | `test/setup.test.ts` |
| Remove what setup added | [uninstall.md](./uninstall.md) | `va uninstall` in a terminal, `va uninstall --yes` | `test/setup.test.ts` |
| Tool readiness | [doctor.md](./doctor.md) | `va doctor`, MCP `doctor` | none |
| Survey and plan | [survey-and-plan.md](./survey-and-plan.md) | `va survey`, `va plan --write`, MCP `survey_repo`, `plan_verification` | `test/survey-plan.test.ts` |
| Check registry and runs | [checks.md](./checks.md) | `va checks`, `checks add`, `checks rm`, `checks sync`, `va run`, MCP `register_check`, `list_checks`, `run_check` | `test/mcp-cli.test.ts` |
| Fail-first proof | [can-fail.md](./can-fail.md) | `va can-fail --edit`, `--patch`, `--against`, `va restore`, MCP `check_can_fail` | `test/proof.test.ts` |
| Repeatable runs | [same.md](./same.md) | `va same`, MCP `check_determinism` | `test/proof.test.ts` |
| Affected checks and drift | [affected-and-drift.md](./affected-and-drift.md) | `va affected`, `va affected --run`, `va drift`, MCP `run_affected_checks`, `verification_drift` | `test/proof.test.ts` |
| Evidence report | [report.md](./report.md) | `va attach`, `va note`, `va report`, `va new-run`, MCP `record_artifact`, `record_note`, `evidence_report` | `test/proof.test.ts` |
| Publish evidence | [publish.md](./publish.md) | `va publish`, `va publish --yes`, MCP `publish_evidence` | `test/mcp-cli.test.ts` (refusal only) |
| The MCP server | [mcp-server.md](./mcp-server.md) | `va mcp` started by an agent | `test/mcp-cli.test.ts` |
