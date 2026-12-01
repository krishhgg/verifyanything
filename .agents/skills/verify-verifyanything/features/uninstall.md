# Remove what setup added

`va uninstall` removes the `verifyanything` MCP server entry and the `verify-anything` skill folder from each agent, and only those. Entries and skill folders that setup did not create stay. The person's other config should read the same afterwards.

## Sub-features

- `uninstall-interactive` lists agents with the registered ones preselected, shows the plan, and applies it after a yes.
- `uninstall-flags` removes without prompts with `--yes`, from every agent or from `--client <id>` only.
- `uninstall-keeps-others` leaves other servers, other settings, and skill folders it did not install.
- `uninstall-bytes` leaves each config file byte for byte as it was before setup.

## How to get to it (user POV)

- `va uninstall` in a terminal.
- `va uninstall --yes`, or `va uninstall --client cursor --yes`.

## Driving it with tmux and the CLI

Preconditions:

- Setup ran on `<root>/home` for all three agents, and no `claude`, `codex`, or `cursor-agent` command and no Blocked step has run against it since. Those change config files. [setup.md](./setup.md) says where in its steps to come here.
- `<root>/home-before.txt` holds the hashes taken before setup (see [setup.md](./setup.md)).

- **Interactive.** `tmux -L <socket> new-session -d -s uninstall -x 100 -y 40 "cd <root> && VA_HOME=<root>/home node <checkout>/dist/cli.js uninstall; echo EXIT=\$?; sleep 600"`. At `Remove Verify Anything from which agents?` all three rows show `◼` and `(detected, already registered)`. Send `Enter`. The plan has six `change` lines: three `Remove the "verifyanything" MCP server` and three `Remove the verify-anything skill from`. At `Apply these changes?` send `Enter`. `Results` shows six `ok ... removed` lines, then `Done. Restart Claude Code, Codex, Cursor.` and `EXIT=0`.
- **Others stay.** `.claude.json` and `.cursor/mcp.json` still have `mcpServers.other`; `config.toml` still has `model = "gpt-5"` and `[mcp_servers.other]`. No `verifyanything` string is left in any of them.
- **Bytes.** `(cd <root>/home && find . -type f | sort | xargs sha256sum) > <root>/home-after.txt`, then `diff <root>/home-before.txt <root>/home-after.txt`. With the fixture's configs (two-space JSON that already has `mcpServers`), the only differences are the added `.va.backup` files. Then repeat with a config in another shape, for example `printf '{"theme":"dark"}' > <root>/home/.cursor/mcp.json` before setup: after uninstall it reads `{"theme": "dark", "mcpServers": {}}` across five lines. Report that difference; it is a known bug, not a pass.
- **Foreign skill stays.** `mkdir -p <root>/home/.agents/skills/verify-anything`, then `va uninstall --home <root>/home --yes`. That folder has no `.verifyanything.json` marker, so it stays.
- **Proof.** Attach the pane text and the `diff` output with `--feature uninstall`.

## Gotchas

- Uninstall rewrites JSON configs with two-space indentation and leaves an empty `"mcpServers": {}` when setup added that key. A config in any other format does not come back byte for byte.
- The `.va.backup` files stay after uninstall. They hold the config as it was before the first setup.
- Running a client CLI between setup and uninstall changes its config file, so the byte comparison then shows that client's own edits too.
- With `--client`, only that agent's entry and skill go. Without it, uninstall checks every agent and the `~/.agents/skills` copy.
