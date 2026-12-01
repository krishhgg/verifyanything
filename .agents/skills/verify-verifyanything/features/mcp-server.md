# The MCP server

`va mcp` is a stdio MCP server that agents start for themselves. It offers the same features as the CLI as 18 tools and 3 prompts, with instructions that tell the agent the order to use them in. Every tool takes an optional `repo`; without it the server uses its working directory. Errors come back as tool errors with a message, never as a crash.

## Sub-features

- `mcp-list` lists the tools `check_can_fail`, `check_determinism`, `doctor`, `evidence_report`, `list_checks`, `new_evidence_run`, `plan_verification`, `publish_evidence`, `record_artifact`, `record_note`, `register_check`, `remove_check`, `restore_interrupted_break`, `run_affected_checks`, `run_check`, `survey_repo`, `sync_check`, `verification_drift`, and the prompts `set_up_verification`, `verify_change`, `maintain_verification`.
- `mcp-call` runs a tool and returns JSON or Markdown text.
- `mcp-errors` returns `isError: true` with a message that says what to do.
- `mcp-cwd` resolves `repo` to the git root of the given path, or of the server's working directory.
- `mcp-agent` works inside a real agent that starts it from its config.

## How to get to it (user POV)

- An agent whose config has the `verifyanything` server, after `va setup`.
- `claude -p ... --mcp-config <file> --strict-mcp-config`, with `<file>` naming `node <checkout>/dist/cli.js mcp`.
- `scripts/mcp-call.mjs` for one request at a time.

## Driving it with an MCP client

Preconditions:

- A fresh root. For the agent drive, a logged-in `claude` CLI, and no check registered yet (drive this before [checks.md](./checks.md), or expect the reply to count the checks registered so far).

- **List.** `node .agents/skills/verify-verifyanything/scripts/mcp-call.mjs list --repo <root>/repo` prints the 18 tools in alphabetical order and the 3 prompts in the order above.
- **Call.** `mcp-call.mjs call survey_repo '{}' --repo <root>/repo` prints JSON whose `root` is `<root>/repo` and whose `commands` include `npm test`.
- **Repo from a subfolder.** `mcp-call.mjs call list_checks '{"repo":"<root>/repo/src"}' --repo /tmp` answers for `<root>/repo`, because `repo` resolves to the git root.
- **Errors.** `mcp-call.mjs call run_check '{"checkId":"missing"}' --repo <root>/repo` prints `No check "missing" in .verify/checks.json. List checks with \`va checks\`.` and exits 1. `publish_evidence` in a repo with recorded evidence but no remote returns `No git remote named "origin".`; with no evidence yet it returns `No evidence to publish yet.` first.
- **Inside an agent.** Write `<root>/mcp.json` as `{"mcpServers":{"verifyanything":{"command":"node","args":["<checkout>/dist/cli.js","mcp"]}}}`. From `<root>/repo`, run `claude -p "Use the verifyanything MCP tools to survey this repo and list its checks. Reply with the primary surface and the number of checks." --mcp-config <root>/mcp.json --strict-mcp-config --allowedTools mcp__verifyanything --max-budget-usd 1 --output-format stream-json --verbose < /dev/null > <root>/agent.jsonl`. The last line's `result` names a library and 0 checks, and `grep -o '"name":"mcp__verifyanything__[a-z_]*"' <root>/agent.jsonl` shows `survey_repo` and `list_checks`. It costs about $0.20. This uses your normal agent login and writes nothing to your agent config.
- **Packed build.** `mcp-call.mjs list --bin <prefix>/bin/va` drives an installed package instead of this checkout's `dist/`.
- **Proof.** Attach the list output, one call, one error, and the agent reply with `--feature mcp-server`.

## Gotchas

- Writes to the registry, notes, and artifacts take a state lock, so parallel calls lose nothing (the `state-concurrency` check). A second `check_can_fail` while one runs fails at once instead of waiting; see [can-fail.md](./can-fail.md). Send can-fail calls one at a time.
- Error messages name CLI commands (`va checks`) even over MCP. The MCP equivalent is the tool with the matching name.
- In `claude -p`, MCP tools need `--allowedTools mcp__verifyanything` (or approval). Without it the calls are denied and the agent falls back to reading files.
- The server writes logs to stderr. `mcp-call.mjs` passes them through, so stray lines on stderr are not tool output.
- A `repo` argument that does not exist, or is a file, returns an error that ends `Pass the repository's absolute path as repo.` Without `repo`, a server started outside a git repository refuses every tool except `doctor` with the same advice.
