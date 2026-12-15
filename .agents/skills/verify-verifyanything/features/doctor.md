# Tool readiness

`va doctor` tells a person which verification tools are ready on this machine, grouped by lane, with the command to install each missing one, and whether each agent has the MCP server and the skill.

## Sub-features

- `doctor-probes` lists core, e2e, property, formal, and skills probes as `ok` or `--`, each `--` with an install command.
- `doctor-agents` shows each agent as detected or not, registered or not, and whether the skill is current.
- `doctor-mcp` returns the same report as JSON from the MCP `doctor` tool.

## How to get to it (user POV)

- `va doctor` in a repo, or `va doctor <repo>`.
- `va doctor --json`.
- The MCP `doctor` tool.

## Driving it with the CLI

Preconditions:

- A fresh root. Optionally, setup has run on `<root>/home` for some agents.

- **Probes.** `NO_COLOR=1 va doctor --repo <root>/repo --home <root>/home` prints the groups `core`, `e2e`, `property`, `formal`, `skills`, and `agents`. Under `core`, `ok  Node.js 20.12+` and `ok  git` must show. Each `--` line is followed by an indented install command.
- **Agents.** Before setup: `Claude Code`, `Codex`, `Cursor`, and `Gemini CLI` all show `detected, not registered, no skill`, because the fixture home has all four folders. After default setup (`--all-detected --yes`): `va CLI` is `ok` and each agent shows `skill current` (or `registered, skill current` after `--mcp`). After editing a file under `<root>/home/.claude/skills/verify-anything/`, Claude Code shows `skill changed after setup`.
- **JSON.** `va doctor --repo <root>/repo --home <root>/home --json` has `probes[]` with `id`, `ok`, and `detail`, plus `remedy` on each probe that is not ok, and `clients[]` with `registration`, `skill` (`ours`, `none`, or `foreign`), and `skillCurrent`.
- **MCP.** `VA_HOME=<root>/home node .agents/skills/verify-verifyanything/scripts/mcp-call.mjs call doctor '{}' --repo <root>/repo` returns the probes and the four `clients`. The MCP tool has no home argument; the server reads `VA_HOME`, so always set it here, or the clients describe your real home.
- **Proof.** Attach the CLI output with `--feature doctor`.

## Gotchas

- `--home` (or `VA_HOME`) also moves the `skills` probes: a pstack or TesterArmy skill counts only if it is under the stand-in home's skill folders. The Playwright browsers probe still reads `PLAYWRIGHT_BROWSERS_PATH` or the cache folder under your real home.
- Probes read the machine, not the repo. A repo with Playwright in `package.json` but no `node_modules` shows Playwright as not installed.
- `Connect your agents: run npx verifyanything@latest setup from your home folder.` appears only when an agent is detected without a current skill or working registration.
