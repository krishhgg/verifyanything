---
name: verify-verifyanything
description: Build Verify Anything from this checkout and drive it the way people and agents use it. Covers the `va` CLI in a throwaway git repo, interactive `va setup` and `va uninstall` in a terminal against a stand-in home, and the MCP server as an agent's client, and keeps transcripts and recordings as evidence. Use before opening a PR that changes src/, skill/, or setup, to reproduce a reported bug, or when asked to verify Verify Anything.
---

# Verify Verify Anything

Verify Anything is a CLI (`va`), an MCP server (`va mcp`), and an interactive installer (`va setup`). People touch it three ways: they run `va setup` in a terminal, which writes agent configs in their home directory; they run `va <command>` in a repo; and their agent calls the MCP tools. Drive all three against throwaway state that the fixture script makes, never against your own home or this checkout.

Read [features/README.md](features/README.md) before driving anything. Each feature file there is the recipe for one feature.

## Launch

From the checkout root:

```bash
npm ci                                                        # once per checkout
npm run build                                                 # after every change to src/
node .agents/skills/verify-verifyanything/scripts/fixture.mjs # prints the run root, for example /tmp/va-verify-AbC123
```

The fixture root holds three things:

- `<root>/repo` is a git repo on `main` with `src/calendar.js` (`isLeapYear`) and a `node --test` suite that passes. Its `origin` is `git@github.com:example/leap.git`, and `core.sshCommand` points at `<root>/ssh`, a stand-in for ssh that sends every fetch and push to `<root>/origin.git`.
- `<root>/origin.git` is the bare repo that stands in for GitHub.
- `<root>/home` is a stand-in home that already has configs: `.claude.json`, `.cursor/mcp.json`, and `.gemini/settings.json` with a server named `other`, and `.codex/config.toml` with `model = "gpt-5"` and `[mcp_servers.other]`.

The fixture commit uses fixed dates, so `git -C <root>/repo rev-parse HEAD` prints the same hash every run.

Shell variables do not carry over between an agent's tool calls. Write the root path into each command, or set `ROOT=<root>` at the start of each call. The recipes write `va` for `node <checkout>/dist/cli.js`; this checkout's build is the thing under test, not a global install.

Ready when Doctor prints `healthy:`. Any number of runs can go side by side: each has its own fixture directory and its own tmux server, on the socket named after the root (`tmux -L va-verify-AbC123`).

**Never run `va setup`, `va uninstall`, or `va doctor` without `--home <root>/home` or `VA_HOME=<root>/home`.** Without it they read and edit your real `~/.claude.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`, and `~/.gemini/settings.json`. The same goes for the client CLIs you use to read the configs back: always set `HOME=<root>/home`.

## Doctor

```bash
node .agents/skills/verify-verifyanything/scripts/doctor.mjs
```

Healthy output has `ok` lines for node, git, dependencies, build, and cli, and ends with `healthy: <checkout> at version 0.1.0 is ready to drive.` (the version from `package.json`). Exit code 0.

- `FAIL build` means `src/` changed after the last build. Run `npm run build`, or you will drive old code.
- `--` lines are optional drivers: tmux, asciinema, claude, codex, cursor-agent. When one is missing, report the steps that need it as not verified. Do not drive them some other way and call it the same proof.

Run Doctor before the first drive and again after anything surprising. Never drive a fixture this run did not make.

## Drive

Three harnesses, one per way people use the tool.

**The CLI.** Run the built CLI against the fixture with `NO_COLOR=1`, so transcripts have no escape codes. Every command takes `--repo` and `--json`.

```bash
NO_COLOR=1 node dist/cli.js survey --repo /tmp/va-verify-AbC123/repo
NO_COLOR=1 node dist/cli.js checks add unit --repo /tmp/va-verify-AbC123/repo --lane unit --covers 'src/**' --sync -- npm test
```

Flags for `va` go before `--`. Everything after `--` is the command under test.

**The terminal.** Interactive setup and uninstall need a real terminal. Use tmux on the run's own socket, and record with asciinema inside it:

```bash
S=va-verify-AbC123   # basename of the root
tmux -L $S new-session -d -s setup -x 100 -y 40 "cd /tmp/va-verify-AbC123 && VA_HOME=/tmp/va-verify-AbC123/home asciinema rec -q --overwrite -c 'node <checkout>/dist/cli.js setup' /tmp/va-verify-AbC123/setup.cast; echo EXIT=\$?; sleep 600"
timeout 15 bash -c "until tmux -L $S capture-pane -p -t setup | grep -q 'Which agents'; do sleep 0.2; done"
tmux -L $S send-keys -t setup Space Down Space Enter
tmux -L $S capture-pane -p -J -t setup -S -200
```

Wait for the prompt text before each key press. Keys sent early are lost or land on the wrong prompt.

**The MCP server.** Act as the agent's client. If this checkout's server is connected to you as an MCP server (`--mcp-config` with `"command": "node", "args": ["<checkout>/dist/cli.js", "mcp"]`), call its tools directly and pass `repo` as the fixture path. Otherwise use the helper, which starts the server on stdio exactly as an agent does:

```bash
node .agents/skills/verify-verifyanything/scripts/mcp-call.mjs list --repo /tmp/va-verify-AbC123/repo
node .agents/skills/verify-verifyanything/scripts/mcp-call.mjs call survey_repo '{}' --repo /tmp/va-verify-AbC123/repo
```

Stable handles:

- Prompt strings: `Which agents should get Verify Anything?`, `Also register the optional MCP server (not needed — agents use the va CLI and skill directly)?`, `Apply these changes?`, `Remove Verify Anything from which agents?`.
- Verdict words in CLI output: `can fail`, `never-fails`, `deterministic`, `not deterministic`, `in sync`, `needs review`, `uncommitted`.
- JSON fields: `verdict`, `restored`, `status`, `checks[].failFirst`, `checks[].syncCommit`.
- The 18 MCP tool names and 3 prompt names listed in [features/mcp-server.md](features/mcp-server.md).

## Evidence

Start each verification with `node dist/cli.js new-run` from the checkout root, so the report holds only this change's evidence. Write each drive's transcript (the commands, their output, and exit codes) to `<root>/evidence/<feature>.txt`. Then record it in this checkout, so it survives Cleanup:

```bash
node dist/cli.js attach /tmp/va-verify-AbC123/evidence/can-fail.txt --label "can-fail restores calendar.js" --feature can-fail --proves "a real break fails the check and the file comes back byte for byte"
```

Run `attach`, `note`, and `report` from the checkout root without `--repo`. They default to this checkout, so evidence lands in its `.verify/runs/<run>/` (gitignored). Commands aimed at the fixture always carry `--repo <root>/repo`. Mixing the two up puts evidence in the fixture, and Cleanup deletes it.

- Drive the built binary. Calling `src/core` functions from a script is a unit test, not a drive.
- Capture the action and the resulting state: the command, its output, its exit code, and the files it wrote.
- Read side effects back through a second path: `claude mcp get`, `codex mcp get`, and `cursor-agent mcp list-tools` for setup; `sha256sum` before and after for can-fail; `git --git-dir <root>/origin.git ls-tree` for publish; `cat .verify/checks.json` for the registry.
- No mocks. The fake GitHub remote is a real bare repo, and `publish` really pushes to it.
- `asciinema cat <root>/setup.cast` replays a recording as text. Attach the `.cast` file itself; `asciinema play` replays it.

Finish with `node dist/cli.js report --not-verified "<each path you did not drive>" --close` from the checkout root and put its Markdown in the PR. `--close` starts a fresh run, so the next change does not inherit this one's evidence.

## Cleanup

```bash
node .agents/skills/verify-verifyanything/scripts/cleanup.mjs /tmp/va-verify-AbC123
```

It stops the tmux server on the run's socket and deletes the root. It refuses any directory without the `.va-verify-fixture` marker that `fixture.mjs` writes. It never touches this checkout, so evidence in `.verify/runs/` survives. After cleanup, `ls .verify/runs/$(cat .verify/runs/CURRENT)/artifacts` still lists what you attached.

Stop a process you started in the background by the PID you recorded, never by name (`pkill node` would also kill the agent's own MCP servers). Run Cleanup after a failed attempt too, so broken runs do not leave tmux servers behind.

## Helpers

All five live in `scripts/`, are executable, and print what to do when they fail.

| Script | What it does |
| --- | --- |
| `doctor.mjs [--json]` | Read-only health check. Exit 0 when the checkout is ready to drive. |
| `fixture.mjs [--json]` | Makes a new root with `repo/`, `origin.git/`, the stand-in `ssh`, and `home/`. Prints the root, or `{"root","repo","origin","home"}` with `--json`. |
| `mcp-call.mjs list\|call <tool> '<json>' [--repo DIR] [--bin PATH]` | Starts the MCP server on stdio and sends one request. `--bin` drives another build, such as a packed install's `bin/va`. Exit 1 when the tool returns an error. |
| `cleanup.mjs <root>` | Stops the run's tmux server and removes the root. |
| `skill-links.mjs [dir ...]` | Checks the Markdown in `skill/verify-anything` and this skill: every relative link and `#anchor` resolves, and the bundled skill's Tools table names only MCP tools the server registers. Registered as the `skill-links` check. Run it after you edit either skill. |
