# Remove what setup added

`va uninstall` removes the `verifyanything` MCP server entry and the `verify-anything` skill folder from each agent, and only those. Entries and skill folders that setup did not create stay. The person's other config should read the same afterwards.

## Sub-features

- `uninstall-interactive` lists agents with the registered ones preselected, shows the plan, and applies it after a yes.
- `uninstall-flags` removes without prompts with `--yes`, from every agent or from `--client <id>` only.
- `uninstall-keeps-others` leaves other servers, other settings, and skill folders it did not install.
- `uninstall-bytes` puts back each config file byte for byte as it was before setup, then deletes the `.va.backup` copy and the empty folders setup created.
- `uninstall-no-skill` removes only the MCP entries with `--no-skill` (or `--skill false`) and leaves every skill folder.

## How to get to it (user POV)

- `va uninstall` in a terminal.
- `va uninstall --yes`, or `va uninstall --client cursor --yes`.

## Driving it with tmux and the CLI

Preconditions:

- Setup ran on `<root>/home` for all four agents, and no `claude`, `codex`, `cursor-agent`, or `gemini` command and no Blocked step has run against it since. Those change config files. [setup.md](./setup.md) says where in its steps to come here.
- `<root>/home-before.txt` holds the hashes taken before setup (see [setup.md](./setup.md)).

- **Interactive.** `tmux -L <socket> new-session -d -s uninstall -x 100 -y 40 "cd <root> && VA_HOME=<root>/home node <checkout>/dist/cli.js uninstall; echo EXIT=\$?; sleep 600"`. At `Remove Verify Anything from which agents?` all configured rows show `◼`. Send `Enter`. The plan lists MCP removals (when installed), skill removals, and the managed `va` CLI launcher removal once no skill remains. At `Apply these changes?` send `Enter`. `Results` shows `ok` lines (`MCP server: removed; restored <file> byte for byte and deleted <file>.va.backup`, `skill: removed`, `va CLI launcher: removed`), then `Done. Restart ...` and `EXIT=0`.
- **Others stay.** `.claude.json`, `.cursor/mcp.json`, and `.gemini/settings.json` still have `mcpServers.other`; `config.toml` still has `model = "gpt-5"` and `[mcp_servers.other]`. No `verifyanything` string is left in any of them.
- **Bytes.** `(cd <root>/home && find . -type f | sort | xargs sha256sum) > <root>/home-after.txt`, then `diff <root>/home-before.txt <root>/home-after.txt` prints nothing: every config is back byte for byte and no `.va.backup` is left. `find <root>/home -type d` lists only `.claude`, `.codex`, `.cursor`, and `.gemini`, because uninstall deletes the empty `skills/` and launcher folders setup created. Any difference is a regression.
- **Another shape.** `printf '{"theme":"dark"}' > <root>/home/.cursor/mcp.json`, then `va setup --home <root>/home --client cursor --mcp --no-skill --yes` and `va uninstall --home <root>/home --client cursor --yes`. `cat <root>/home/.cursor/mcp.json` prints `{"theme":"dark"}` with no newline, as written, and `ls -A <root>/home/.cursor` shows only `mcp.json`.
- **Skill kept.** `va setup --home <root>/home --client cursor --mcp --yes`, then `va uninstall --home <root>/home --no-skill --dry-run` lists only `Remove the "verifyanything" MCP server from Cursor`. With `--yes` instead of `--dry-run`, `<root>/home/.cursor/skills/verify-anything/SKILL.md` and the managed `va` launcher stay.
- **Foreign skill stays.** `mkdir -p <root>/home/.agents/skills/verify-anything`, then `va uninstall --home <root>/home --yes`. That folder has no `.verifyanything.json` marker, so it stays, and with nothing else to remove uninstall prints `Nothing to remove.`
- **Proof.** Attach the pane text and the `diff` output with `--feature uninstall`.

## Gotchas

- Uninstall puts the backup's bytes back only when setup's entry is the only change since setup. If something else edited the file in between (you, or a client CLI), it removes just setup's entry, keeps the other edits, and keeps the `.va.backup` file, and its result line says where the copy is.
- Running a client CLI between setup and uninstall changes its config file, so the byte comparison then shows that client's own edits too.
- With `--client`, only that agent's entry and skill go. Without it, uninstall checks every agent and the `~/.agents/skills` copy.
