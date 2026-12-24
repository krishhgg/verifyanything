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

## Scripted e2e checks

These run the built CLI the way the recipes do. Each has an entry in `.verify/checks.json` under the id shown. `npx vitest run --config test/e2e/vitest.config.ts` builds once and runs every `test/e2e` file; pass one file to run only that one. The two scripts need `npm run build` first. The `e2e` workflow runs the `test/e2e` files and `scripts/e2e-node-versions.mjs` on every PR. Run `scripts/e2e-verify-skill.mjs` yourself after you change this skill.

| Check | Id | What it drives | Needs |
| --- | --- | --- | --- |
| `test/e2e/setup-pty.e2e.ts` | `e2e-setup-pty` | Interactive `va setup` and `va uninstall` in a real terminal against a stand-in home, through yes, no, Ctrl-C, `--dry-run`, `--no-skill`, a second run, and uninstall, which leaves every config byte for byte as it was, a hand-formatted one too, with no backup left. | `python3`. `asciinema` for the recording; without it that assertion is skipped. |
| `test/e2e/clients.e2e.ts` | `e2e-clients` | Real Claude Code, Codex, Cursor, and Gemini CLIs read the config setup wrote, start or parse the server, and stop listing it after uninstall. | `claude`, `codex`, `cursor-agent`, `gemini` on `PATH` (outside `node_modules`). A missing one skips its test. CI installs them on Linux only. |
| `test/e2e/tarball.e2e.ts` | `e2e-tarball` | Packs the package, installs it into an empty prefix, and runs survey through report, the MCP server, setup, and uninstall from that install. Also checks that `npx verifyanything setup`, and setup run from a project's node_modules, register a copy in the home that serves every tool from a repo whose `.npmrc` names other code. | `npm` |
| `scripts/e2e-node-versions.mjs` | `node-determinism` | Survey, plan, and report print the same bytes on Node 20.12, 22, and 24 for four fixture repos. | Downloads Node builds into `~/.cache/verifyanything/node` (or `$VA_NODE_CACHE`) on the first run. |
| `test/e2e/cli-same-also.e2e.ts` | `e2e-same-also` | `va same -- <command> --also "<other>"`, `--also` before `--`, and an `--also` that belongs to the command. | |
| `test/e2e/cli-checks-update.e2e.ts` | `e2e-checks-update` | `va checks add` on an existing check keeps its globs without `--covers` and replaces them with it. | |
| `test/e2e/cli-setup-closing.e2e.ts` | `e2e-setup-closing` | The last line of `va setup` and `va uninstall` after a change, no change, a blocked entry, and nothing to remove. | |
| `test/e2e/cli-run-output.e2e.ts` | `e2e-run-output` | The `output:` path from `va run` and `va affected --run` opens from the repo root. | |
| `scripts/e2e-verify-skill.mjs` | `verify-skill` | This skill's helpers, a can-fail drive from [can-fail.md](./can-fail.md), `va drift` on this map, and that every scripted check this map names exists. | |

A scripted check proves only what its assertions check. For the report, drive the recipe of each feature a change touches and attach the transcript, as [SKILL.md](../SKILL.md#evidence) says.

## Features

| Feature | File | Entry points | Scripted checks |
| --- | --- | --- | --- |
| Set up a project | [init.md](./init.md) | `va init --dry-run`, `va init --yes --plan`, `--github`, `--undo` | `test/init.test.ts`, `test/init-apply.test.ts`, `test/init-github.test.ts`, `test/skill-recipes.test.ts` |
| Connect agents | [setup.md](./setup.md) | `va setup` in a terminal, `va setup --client ... --yes`, `--dry-run`, `--json` | `test/setup.test.ts`, `test/e2e/setup-pty.e2e.ts`, `test/e2e/clients.e2e.ts`, `test/e2e/cli-setup-closing.e2e.ts`, `test/e2e/tarball.e2e.ts` |
| Remove what setup added | [uninstall.md](./uninstall.md) | `va uninstall` in a terminal, `va uninstall --yes` | `test/setup.test.ts`, `test/e2e/setup-pty.e2e.ts`, `test/e2e/clients.e2e.ts`, `test/e2e/cli-setup-closing.e2e.ts`, `test/e2e/tarball.e2e.ts` |
| Tool readiness | [doctor.md](./doctor.md) | `va doctor`, MCP `doctor` | none |
| Survey and plan | [survey-and-plan.md](./survey-and-plan.md) | `va survey`, `va plan --write`, MCP `survey_repo`, `plan_verification` | `test/survey-plan.test.ts`, `scripts/e2e-node-versions.mjs`, `test/e2e/tarball.e2e.ts` |
| Check registry and runs | [checks.md](./checks.md) | `va checks`, `checks add`, `checks rm`, `checks sync`, `va run`, MCP `register_check`, `list_checks`, `run_check` | `test/mcp-cli.test.ts`, `test/e2e/cli-checks-update.e2e.ts`, `test/e2e/cli-run-output.e2e.ts` |
| Fail-first proof | [can-fail.md](./can-fail.md) | `va can-fail --edit`, `--patch`, `--against`, `va restore`, MCP `check_can_fail` | `test/proof.test.ts`, `scripts/e2e-verify-skill.mjs` |
| Repeatable runs | [same.md](./same.md) | `va same`, MCP `check_determinism` | `test/proof.test.ts`, `test/e2e/cli-same-also.e2e.ts` |
| Affected checks and drift | [affected-and-drift.md](./affected-and-drift.md) | `va affected`, `va affected --run`, `va drift`, MCP `run_affected_checks`, `verification_drift` | `test/proof.test.ts`, `test/e2e/cli-run-output.e2e.ts` |
| Evidence report | [report.md](./report.md) | `va attach`, `va note`, `va report`, `va new-run`, MCP `record_artifact`, `record_note`, `evidence_report` | `test/proof.test.ts`, `scripts/e2e-node-versions.mjs`, `test/e2e/tarball.e2e.ts` |
| Publish evidence | [publish.md](./publish.md) | `va publish`, `va publish --yes`, MCP `publish_evidence` | `test/mcp-cli.test.ts` (refusal only) |
| The MCP server | [mcp-server.md](./mcp-server.md) | `va mcp` started by an agent | `test/mcp-cli.test.ts`, `test/e2e/clients.e2e.ts`, `test/e2e/tarball.e2e.ts`, `scripts/e2e-verify-skill.mjs` |
