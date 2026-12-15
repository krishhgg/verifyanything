# Connect agents

A person runs `va setup` (usually `npx verifyanything setup`), picks agents from a list, reviews the exact changes, and approves. By default setup installs the `verify-anything` skill into each chosen agent's skills folder plus a fixed per-user `va` CLI launcher; passing `--mcp` also registers an optional `verifyanything` MCP server in each chosen agent's config, backs up every file it edits, and keeps every byte of config that is not its own. A second run changes nothing.

## Sub-features

- `setup-interactive` picks agents and optional MCP registration in a terminal, shows the plan, and applies it after a yes.
- `setup-cancel` makes no change when the person answers no or presses Ctrl-C.
- `setup-flags` applies the same plan without prompts: `--client <id>` (repeatable), `--all-detected`, `--mcp`, `--no-mcp`, `--no-skill` (with `--mcp`), `--yes`.
- `setup-plan-only` shows the plan and exits 1 without `--yes`; `--dry-run` shows it and exits 0. Neither writes anything.
- `setup-skill-only` with no client installs only the skill (to `~/.agents/skills/verify-anything`) and the managed `va` CLI launcher.
- `setup-idempotent` reports every action as `current` on a second run.
- `setup-blocked` refuses to replace a `verifyanything` entry it did not create, or a config it cannot parse, unless `--mcp --force`.
- `setup-clients-read` proves each real agent CLI reads and starts the server setup wrote.

## How to get to it (user POV)

- `npx verifyanything setup` in a terminal opened in the home folder, or `va setup`.
- `va setup --client claude-code --client codex --client cursor --client gemini-cli --yes` (CLI + skill default) or with `--mcp` to also register MCP servers.
- `va setup --dry-run --json` to see the plan as data.

## Driving it with tmux and the CLI

Preconditions:

- A fresh root. `<root>/home` has its original configs. Save their hashes first: `(cd <root>/home && find . -type f | sort | xargs sha256sum) > <root>/home-before.txt`.
- Drive the steps in this order. The Blocked step and the client readbacks change config files, so run [uninstall.md](./uninstall.md) right after the Plan only step, then run setup again before Blocked.

- **Interactive (CLI + skill default, plus optional MCP).** Start setup in tmux under asciinema, as in [SKILL.md](../SKILL.md#drive). Wait for `Which agents should get Verify Anything?`. The list shows `◼ Claude Code (detected)`, `◼ Codex (detected)`, `◼ Cursor (detected)`, and `◼ Gemini CLI (detected)`: setup preselects every agent whose folder it finds, and the fixture home has all four. Send `Enter` to keep all four. `Space` would deselect the focused row. At `Also register the optional MCP server (not needed — agents use the va CLI and skill directly)?`, default is No (skill + managed `va` CLI launcher only); send `Enter` to test default mode, or `Left Enter` (Yes) / run `va setup --home <root>/home --all-detected --mcp --yes` to exercise MCP registration too. In MCP mode, `Planned changes` lists the `va` CLI launcher, four `Add the "verifyanything" MCP server` lines (each with `edits <root>/home/<file>, first backup at <file>.va.backup`), and four `Install the verify-anything skill` lines. At `Apply these changes?` send `Enter`. `Results` shows `ok` lines and ends with `Restart Claude Code, Codex, Cursor, Gemini CLI, open a repo, and ask:` and `EXIT=0`.
- **Cancel.** In a second session, pick one agent, and at `Apply these changes?` send `Right Enter` (No). The pane shows `No changes made.` and no file in `<root>/home` changes during that session. Pressing `C-c` at the first prompt does the same.
- **Files written.** Each agent's `skills/verify-anything/` has `SKILL.md`, `references/`, and a `.verifyanything.json` marker recording `launcher`, `node`, and `script`, and the managed launcher exists at `<root>/home/.local/share/verifyanything/bin/va` (or macOS/Windows equivalent). When `--mcp` ran, `<root>/home/.claude.json` still has `numStartups: 4` and `mcpServers.other`, `<root>/home/.codex/config.toml` still starts with `model = "gpt-5"` and `[mcp_servers.other]`, `<root>/home/.cursor/mcp.json` and `<root>/home/.gemini/settings.json` keep their `other` server, and each edited file has a `.va.backup` matching `home-before.txt`.
- **Second run.** `va setup --home <root>/home --client claude-code --client codex --client cursor --client gemini-cli --yes` prints `already up to date` lines, then `Everything is already set up.` with no restart line. No file hash changes.
- **Plan only.** On a home where Cursor is not set up yet, `va setup --home <root>/home --client cursor --mcp --no-skill` (no `--yes`) prints `change  Cursor: Add the "verifyanything" MCP server ...` and `Rerun with --yes to apply`, and exits 1 (omitting `--mcp` with `--no-skill` exits 2 with `Nothing to install`). When Cursor is already set up it prints `current` and `Everything is already set up.`, and exits 0. With `--dry-run` it prints `Dry run: nothing was written.` and exits 0. Hashes do not change either way.
- **Blocked.** Write `{"mcpServers":{"verifyanything":{"command":"someone-else"}}}` to `<root>/home/.cursor/mcp.json`, then `va setup --home <root>/home --client cursor --mcp --no-skill --yes`. It prints `fail` with `already has an MCP server named "verifyanything" that setup did not create`, ends with `1 change failed. Fix what the fail line says, then rerun.`, exits 1, and the file is unchanged. Without `--yes` the same plan shows `blocked`, ends with `Nothing can change until the blocked lines above are fixed.`, and exits 1. `--mcp --force` replaces it.
- **Claude Code reads it.** `HOME=<root>/home CLAUDE_CONFIG_DIR=<root>/home claude mcp get verifyanything` prints `Status: ✔ Connected`. No login needed. Claude Code rewrites `.claude.json` when it runs, so take hashes for the uninstall check before this step.
- **Codex reads it.** `HOME=<root>/home CODEX_HOME=<root>/home/.codex codex mcp get verifyanything` prints `enabled: true`, the command, `startup_timeout_sec: 30`, and `tool_timeout_sec: 1800`, after a `WARNING: proceeding, even though we could not create PATH aliases` line that Codex prints for any home under `/tmp`. No login needed. `codex mcp list` only parses the config; it does not start the server.
- **Cursor reads it.** `HOME=<root>/home cursor-agent mcp list` prints `verifyanything: ready`, and `HOME=<root>/home cursor-agent mcp list-tools verifyanything` prints `Tools for verifyanything (18):` and the 18 tools. No login needed. cursor-agent 2026.09.15 does not list the fixture's `other` server, whose command `other-server` does not exist; older versions showed it as `other: Error: Connection failed`. Run the client CLIs from a folder other than `<root>/home`: run from the home itself, Cursor treats `~/.cursor/mcp.json` as a project config and shows every server as `not loaded (needs approval)`.
- **Proof.** Attach the `.cast` file, the final pane text, and the readback output with `--feature setup`.

## Gotchas

- Without `--home` or `VA_HOME`, setup edits your real agent configs. Every command here carries one.
- With a stand-in home, setup ignores agent binaries on `PATH` and edits files directly. With your real home and `claude` installed, it runs `claude mcp add --scope user` instead. That branch is not driven here.
- The plan box wraps long paths over several lines. Search the pane with `capture-pane -J` so wrapped lines join.
- The entry starts the server with Node by full path. From this checkout (launcher `local`, the default for a checkout) it runs `<checkout>/dist/cli.js`, so a rebuild takes effect on the next start. From a published package (npx, a global install, or `--launcher copy`), setup first installs a copy of itself in the user data folder, `<home>/.local/share/verifyanything/<version>` on Linux, `<home>/Library/Application Support/verifyanything/<version>` on macOS, and the entry runs that copy's `dist/cli.js`. No repo's `.npmrc` can then choose the code. Setup writes a Node path that survives an upgrade when it finds one (Homebrew, or a Volta, asdf, mise, or fnm shim), and otherwise the exact path of the Node that ran setup, which a version manager upgrade can remove.
- Setup creates `skills/` folders under `.codex` and `.cursor` when they are missing, and records that it did. Uninstall deletes them again once they are empty.
- With `--yes`, the last line says what to do: `Restart your agents so they load the change.` only after a change, `Everything is already set up.` when nothing changed, and a count of failed changes when any failed. In a terminal, setup and uninstall end instead with a line that names the agents to restart: setup with `Restart Claude Code, Codex, Cursor, Gemini CLI, open a repo, and ask:` and two example requests, uninstall with `Done. Restart Claude Code, Codex, Cursor, Gemini CLI.`
- Set `VA_HOME` or `--home` for setup, never `HOME`. With `HOME=<root>/home`, the stand-in counts as your real home, so setup plans to run `claude mcp add --scope user` instead of editing the file, and the plan shows a `runs:` line. Answer No if you see one.
