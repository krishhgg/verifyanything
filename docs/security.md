# Security, Setup Internals, and Privacy

This document explains what `va setup` and `va uninstall` change on your machine, how Verify Anything keeps repo files from hijacking your agent's tools, and what stays local versus what `va publish` pushes.

## What `va setup` installs

By default, after you review the plan and approve:

1. **The `verify-anything` skill** is copied into each selected agent's skills folder (Claude Code, Codex, Cursor, and Gemini CLI, or `~/.agents/skills` when no `--client` is selected).
2. **A fixed `va` CLI launcher** is installed in your user data folder:
   - Linux: `~/.local/share/verifyanything/bin/va`
   - macOS: `~/Library/Application Support/verifyanything/bin/va`
   - Windows: `%LOCALAPPDATA%\verifyanything\bin\va.cmd`
3. **A pinned copy of Verify Anything** is stored under `<data-dir>/verifyanything/<version>` and invoked by the launcher with Node by full path.

Your agents' MCP config files are left untouched unless you pass `--mcp`, opt into MCP during interactive setup, or already have a setup-created `verifyanything` MCP entry (which setup keeps up to date).

- Setup creates user data folders accessible only to your user (`0700` on POSIX) and refuses a target path another user could modify.
- When you run `node dist/cli.js setup` from a local clone of this repository, the launcher (and any optional MCP entry) runs that clone directly instead of making a separate copy.

### Optional MCP registration (`--mcp`)

When you opt into MCP, setup adds one server entry named `verifyanything` in each selected agent's config, editing the file as text so your comments, key order, and formatting stay intact:

- Custom settings you add to that entry (such as `env` vars or longer timeouts) are preserved across re-runs of `va setup`; setup updates only the launch command and lists kept settings in its plan.
- Environment overrides respected by each agent are honored by setup: `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and `GEMINI_CLI_HOME`.
- If Claude Code keeps settings in the older `~/.claude/.config.json`, setup edits that file. An empty `.config.json` next to `~/.claude.json` is left untouched and `~/.claude.json` is edited instead.
- With `--home <dir>`, setup ignores all three environment variables and refuses to read or write anything outside that existing directory.

### Other agents & manual MCP setup

Any agent that reads skills from `~/.agents/skills` can be set up from your home folder with:

```bash
npx verifyanything@latest setup --yes
```

Any agent that supports stdio MCP servers can point directly at Node and the globally installed CLI script by full path (`which node` and `npm root -g` on POSIX, or `where node` in a fresh Command Prompt outside any repo on Windows):

```json
{
  "mcpServers": {
    "verifyanything": {
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/verifyanything/dist/cli.js", "mcp"]
    }
  }
}
```

## Why `va` never runs `npx` inside a repo (and how Node is pinned)

Agents start tools and MCP servers with their working directory set to the repository you have open. Running `npx verifyanything` inside an untrusted repo reads that repo's `.npmrc`, which can redirect the npm registry and execute arbitrary code. On Windows, calling bare `node` or `va` through `cmd.exe` searches the current folder before `PATH`, so a repo could supply its own `node.cmd` or `va.cmd`.

Verify Anything avoids both:

- The managed `va` launcher and optional MCP entry start a per-user copy with Node by full path — nothing is downloaded when an agent runs `va`, and nothing in the open repo can redirect what runs.
- Setup chooses a stable full path to Node that survives upgrades where safe: Homebrew's `bin/node`, fnm's default alias, or an installer's system `PATH` link, verifying first that it starts cleanly with only system directories on `PATH` and matches the running Node version.
- For **nvm** (no upgrade-stable path) and **Volta / asdf / mise** (whose shims select or download a Node version based on the open repository's config), setup writes the exact path of the Node version you ran setup with.
- If you later uninstall that Node version, `va doctor` reports `registered, but <path> no longer exists`. Run `npx verifyanything@latest setup` again from your home folder to update the command while keeping your custom entry settings.
- To upgrade Verify Anything itself, run `npx verifyanything@latest setup` again; setup installs the new version's copy, updates the launcher and any MCP entries, and removes the old copy once nothing references it. Older entries that ran `npx -y verifyanything@latest mcp` are flagged by `va doctor` and migrated by setup.

## Backups, `--force`, and `va uninstall`

Setup never overwrites files or entries it did not create unless you pass `--force`:

- **Skills and launchers:** If the skill directory or managed `va` launcher holds user edits or was created by you, setup leaves it untouched. With `--force`, it moves the existing skill next to the skills folder (`skills.verify-anything.va.backup`, where agents do not load it) or moves an existing launcher file to `va.va.backup`. `va uninstall` restores user-owned backups.
- **Agent config files:** Before first editing a config file, setup saves a copy beside it (`<file>.va.backup`). If the file did not exist yet, setup records `<file>.va.created`. With `--force`, replacing a user-created `verifyanything` entry after initial setup first copies the file to `<file>.va.replaced` (left for you to keep or delete).
- **Uninstalling (`va uninstall`):**
  - If nothing else in an edited config changed, uninstall restores the saved `.va.backup` byte for byte, verifies it, and removes the backup. Files and empty folders created by setup are removed.
  - If you edited the config after setup, uninstall removes only Verify Anything's entry, keeps your edits and the backup file, and prints the backup path.
  - If a config file is unreadable (e.g., invalid JSON/TOML), uninstall leaves it untouched, names the file and error, and exits non-zero.
  - The managed `va` launcher is removed once no setup-installed skill remains; the versioned package copy is removed once no agent config or launcher starts it (including hand-written entries).
  - Use `va uninstall --no-skill` to remove MCP entries while keeping skills and the `va` launcher, or `va uninstall --no-mcp` to remove skills (and the launcher once none remain) while keeping MCP entries.

## Repo files, `can-fail` recovery, and sandboxes

- In a repository, Verify Anything writes only what you or your agent ask for: tracked `.verify/PLAN.md`, `.verify/PROMISES.md`, and `.verify/checks.json`, plus gitignored `.verify/runs/` for evidence. Nothing is committed or pushed automatically.
- `va can-fail` takes a lock, edits covered files to plant a break, runs the check, and restores every modified file byte for byte. If killed mid-run, the next `va` command refuses to proceed until `va restore` puts the original bytes back.
- **Sandboxed environments (e.g. Codex `workspace-write`):** When `.git/` or `$HOME` is read-only or network sockets are restricted, Verify Anything falls back to a writable temporary state directory for locks and run evidence and preserves lock ownership across PID namespaces. `va can-fail` still requires write access to the working-tree files it temporarily modifies and restores.

## Privacy, secret masking, and `va publish`

Everything runs locally. Your agent's model provider sees the tool output your agent reads, under that provider's data policy.

- **Command logs stay local:** Raw stdout/stderr from check runs can contain secrets, so `va attach` refuses Verify Anything's own command logs. Copy only the specific lines you want to share into a file or quote them in a note.
- **Refused files:** `va attach` refuses credential files (such as `.env`, `.envrc`, keys, `credentials.json`, agent credential files, and `gh` `hosts.yml`) and container formats it cannot mask (such as archives including Playwright `.zip` traces, databases, and PDFs).
- **Masking:** Reports and attached text artifacts mask credentials in common formats as `***`, though masking is best-effort and cannot guarantee every custom format. Images and videos are kept byte for byte because Verify Anything cannot read text inside pixels — never capture tokens, passwords, or session cookies in screenshots or recordings.
- **Explicit publish review:** `va publish` supports `github.com` remotes only. Running `va publish` first prints a plan listing every file it would push to a `verify-evidence/<run>` branch and what was masked in each. Nothing is pushed until you run `va publish --yes --plan <fingerprint>` with that exact plan's fingerprint.
