# Verify Anything

Point your coding agent at any repo. It sets up the checks that prove a change works, runs them, and brings back proof for the PR.

```bash
npx verifyanything setup
```

Tests passing is not proof when the agent wrote the tests too. Verify Anything gives your agent the method and the tools to do better:

- a project-local **verify skill** that launches your real app and drives it the way a user does, with screenshots, video, or terminal transcripts as evidence;
- **deterministic replay**, so "it glitched once" becomes "frame 160, seed 2, here is the state";
- **property-based tests** and **reference vectors** for logic whose right answer lives outside the code;
- **formal checks** (TLA+, Kani, Lean) for the orderings nobody clicks through: retries, crashes, locks, money, privileged system calls;
- **fail-first proof** for every check, because a check you have never seen fail proves nothing;
- a **PR evidence report** with check results, fail-first proofs, screenshots, and an honest list of what was not verified.

It works on web apps, browser games, APIs, CLIs, desktop apps (Electron, Tauri, native macOS), mobile apps, and libraries, in any language.

## Quick start

### Connect your agent

With Node.js 20.12 or newer installed, open a new terminal, which starts in your home folder, and run:

```bash
npx verifyanything setup
```

Choose your agents (Claude Code, Codex, Cursor, Gemini CLI), review the exact changes, and approve. The agents setup finds on your computer start out selected: press Space to change a choice, then Enter. By default, setup installs the `verify-anything` skill (the method your agent follows) and a fixed per-user `va` CLI launcher so your agent can run `va` directly without adding MCP tools to every prompt. Pass `--mcp` (or answer Yes when prompted) if you also want the optional `verifyanything` MCP server registered. Setup backs up every config file it edits and changes nothing until you approve. Then restart your agent.

Open a repo and ask:

```text
Set up verification for this repo and show me the proof.
```

Later, on any change:

```text
Verify this change and put the evidence in the PR.
```

And after a batch of merges:

```text
Check whether our verification still matches the code.
```

### Use it from the terminal

Every tool the agent uses is also a command. Install the CLI globally to get `va`:

```bash
npm install --global verifyanything
va survey            # what a user touches, how it runs, existing tests, risky code
va plan --write      # verification lanes with tools and steps, saved to .verify/PLAN.md
va doctor            # which tools each lane needs, and how to install the rest
```

Register a check and prove it can fail:

```bash
va checks add unit --lane unit --covers 'src/**' --sync -- npm test
va can-fail --check unit --edit src/leap.ts --find "year % 100 === 0" --replace "false" \
  --describe "the century rule is removed"
```

```text
can fail unit
  The check passes on the current code and fails when the century rule is removed. It can catch this break.
```

For a bug fix, show the new test fails on the base branch:

```bash
va can-fail --check unit --against main
```

Check that a replay is deterministic in two runtimes:

```bash
va same --match "hash (\w+)" -- npm run replay:node --also "npm run replay:chromium"
```

For each change, start a fresh evidence run, run only the checks the change touches, then write the PR body and close the run:

```bash
va new-run
va affected --run
va attach shots/checkout.png --label "Checkout with a coupon" --feature checkout-coupon
va report --not-verified "Safari was not tested" --close
```

A run keeps results until it is closed, so starting each change with `va new-run` keeps another commit's results out of its report. To make the images render in the PR, `va publish` shows what it would push to a `verify-evidence/<run>` branch on your github.com repository, and `va publish --yes --plan <fingerprint>` pushes exactly that. Right after `va report --close`, it publishes the run you just closed.

`va --help` lists everything. Every command except `va mcp` takes `--json`.

## How it works

1. **Survey.** Reads the repo and reports what a user touches, how it launches, which tests and verification already exist, the agent rule files, CI commands, and three kinds of hotspots: code with concurrency, retries, state machines, money, or privileges (formal candidates); code that reads random numbers or the clock (determinism candidates); and pure logic like parsers and math (property-test candidates). Every claim names the file behind it, and guesses are marked as guesses.
2. **Plan.** Turns the survey into lanes, each with a verdict (present, recommended, optional, skip), the reason, the files, the tool choice, the steps, and the bar for done. It also drafts the Verification section for `AGENTS.md`.
3. **Build.** Your agent follows the skill to build each lane in the repo: the rules, the verify skill and its feature map, the replay, the properties, the model. Every scripted check goes into `.verify/checks.json` with the files it covers.
4. **Prove.** `can-fail` runs each check on the current code, plants a break, runs it again, and restores every file byte for byte. Only checks that failed on the break count.
5. **Report.** Every run's output, screenshots, and videos land in `.verify/runs/` (gitignored). `report` turns them into PR-ready Markdown. `publish` can push the evidence to a separate branch of your repository on github.com so images render in the PR, after you approve. It supports github.com remotes only; for other hosts, attach the files by hand.
6. **Maintain.** Each check records the commit where it last matched the code. `drift` lists checks whose covered code changed since then, so a stale pass does not pass for proof.

The repo, not the agent thread, carries what the next agent needs: `AGENTS.md`, `.agents/skills/verify-<app>/`, and `.verify/checks.json`. Open a fresh agent for each task and it still verifies the same way.

## Lanes

| If your code is | The plan reaches for | Because |
| --- | --- | --- |
| UI and app flows | A verify skill that drives the real app (Playwright, TesterArmy e2e, a PTY, XCUITest) | It uses the app like a user and saves evidence |
| A game or simulation | Seeded RNG, tick clock, per-frame state hash, a test harness page, named scenarios | Replays turn glitches into reproducible bug reports |
| Concurrency, retries, state machines, money logic | TLA+ model checking (Kani for Rust, CrossHair for Python) | The bugs live in orderings nobody clicks through |
| Parsers, math, dates, conversions | Property-based tests (fast-check, Hypothesis, proptest, rapid) | Thousands of generated inputs against one rule |
| Logic with an outside right answer | Reference docs with sources, and test vectors | The agent writes the code, not the expected values |
| Simple CRUD | Skip formal | Types, a few tests, and e2e are enough |
| Releases and system-changing apps | A clean VM, real-world checks, a written validation record, attestations | Some failures only show up on real machines |
| Coverage % | A hint, never a gate | It counts lines that ran, not behavior checked |

## What it changes

By default, after you approve, setup installs the `verify-anything` skill folder for each agent you pick and a fixed `va` CLI launcher in your user data folder (`~/.local/share/verifyanything/bin/va` on Linux, `~/Library/Application Support/verifyanything/bin/va` on macOS, and `%LOCALAPPDATA%\verifyanything\bin\va.cmd` on Windows). Your agents' MCP config files stay untouched unless you pass `--mcp` (or opt into MCP during interactive setup), or an agent already has a setup-created `verifyanything` MCP entry that setup keeps up to date.

The `va` launcher (and any optional MCP server entry) starts a copy of Verify Anything that setup keeps in your user data folder: `~/.local/share/verifyanything/<version>` on Linux, `~/Library/Application Support/verifyanything/<version>` on macOS, and `%LOCALAPPDATA%\verifyanything\<version>` on Windows. It starts that copy with Node by full path. Nothing is downloaded when the agent runs `va`, and nothing in the repo the agent has open can change which code runs. Setup makes those folders for you alone, and refuses a place another user could change. When you run setup from a clone of this repo, the launcher (and any optional MCP entry) starts that clone instead.

When you opt into MCP with `--mcp`, setup adds one MCP server entry named `verifyanything` in each selected agent's config, editing the config as text so your comments, order, and spacing stay as they were. You can add your own settings to that entry, such as env vars or a longer timeout. When you run setup again, it changes only the command that starts the server and keeps your settings. The plan lists the ones it keeps.

If you set `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `GEMINI_CLI_HOME`, setup uses those folders, as Codex, Claude Code, and Gemini CLI do. If Claude Code keeps its settings in the older `~/.claude/.config.json`, setup edits that file, as Claude Code does. An empty `.config.json` next to a `~/.claude.json` is not in use, so setup leaves it empty and edits `~/.claude.json`. With `--home`, setup ignores all three variables and changes nothing outside that folder. The folder must already exist.

If the skill folder or managed `va` launcher path holds changes you made, or is a file or folder of your own, setup leaves it alone unless you pass `--force`. With `--force`, it moves your skill folder next to the skills folder (`skills.verify-anything.va.backup`, where agents do not load it) or moves your file next to the launcher (`va.va.backup`). `va uninstall` puts a file or folder of your own back.

Before setup first changes a config file, it saves a copy next to it, named like `mcp.json.va.backup`. If the file did not exist yet, setup leaves a note instead, named like `mcp.json.va.created`. With `--force`, setup replaces a `verifyanything` entry it did not write. If that entry came after setup's saved copy or note, setup first copies the file to a name like `mcp.json.va.replaced`, and leaves that copy for you to keep or delete.

`va uninstall` takes out what setup added. If nothing else in an edited config changed, it puts back the saved copy byte for byte, checks it, and then deletes the copy. It also deletes files setup created, and folders setup created if they are empty. It removes the managed `va` CLI launcher once no setup-installed skill remains, and deletes the copy of Verify Anything in your user data folder once no agent's config or CLI launcher starts it, keeping it while one still does — even a server entry you added by hand. If you changed a config file after setup, uninstall keeps your changes and the saved copy, and tells you where the copy is. If uninstall cannot read a config, for example because of a typo in it, it changes nothing in that file, says which file and why, and ends with an error. `va uninstall --no-skill` removes MCP entries while keeping skills and the `va` launcher; `va uninstall --no-mcp` removes skills (and the launcher once none remain) while keeping MCP entries.

In a repo, only what you or your agent ask for: `.verify/` (plan, check registry, and gitignored run evidence), plus whatever lanes the agent builds. Nothing is committed or pushed unless you ask. `can-fail` edits files while it runs and restores them byte for byte; if it is killed mid-run, the next run or `va restore` puts the files back.

## FAQ

<details>
<summary><strong>Which agents work with it?</strong></summary>

Setup configures Claude Code, Codex, Cursor, and Gemini CLI. Any agent that supports local MCP servers can use it with Node and the CLI's script, both by full path. Install the CLI with `npm install --global verifyanything`, then use the paths `which node` and `npm root -g` print, from a terminal outside any repo:

```json
{ "mcpServers": { "verifyanything": { "command": "/usr/local/bin/node", "args": ["/usr/local/lib/node_modules/verifyanything/dist/cli.js", "mcp"] } } }
```

Do not start it with `npx` in an MCP entry. The agent starts its server from the repo it has open, and npx reads that repo's `.npmrc`, which can name the registry, and so the code, that runs. On Windows, use full paths too: Windows looks for a program named without its folder in the agent's current folder first, so a repo could ship its own `node.cmd`. Run `where node` in a new Command Prompt outside any repo to find Node.

For agents that read skills from `~/.agents/skills`, run `npx verifyanything@latest setup --yes` with no `--client`, from your home folder. It installs the skill to `~/.agents/skills` and installs the managed `va` CLI launcher so the agent never needs `npx` inside a repo. `npx verifyanything@latest uninstall` with no `--client` removes both once no other agent skill remains. An uninstall that names an agent leaves `~/.agents/skills` and the launcher for the others.

</details>

<details>
<summary><strong>Which Node starts the server, and what happens when I upgrade Node?</strong></summary>

Setup writes a full path to Node into each agent's config, so the server starts even from an app that cannot find `node` by itself, such as one opened from the Dock or a desktop menu. It picks a path that keeps working after an upgrade: Homebrew's `bin/node`, fnm's default alias, or the link a Node installer puts on your PATH. Setup first runs that path the way an app would, with only the system folders on PATH. If it cannot start, or starts a different Node version, setup writes the exact path of the Node you ran it with.

The trade-off: a plain `node` would follow upgrades, but apps opened outside a terminal often cannot find it. The exact path of the running Node starts from anywhere, but an upgrade deletes it. Older versions of setup wrote that path.

nvm keeps no path that survives an upgrade, so with nvm setup writes the path of the Node version you ran it with. Volta, asdf, and mise keep a shim that would survive an upgrade, but the shim picks the Node version from the folder it starts in, and an agent starts the server in the repo it has open. A repo that pins an old Node would then choose the Node that runs the server, and Volta and mise would download it. So with those, setup also writes the path of the Node you ran it with. That keeps working until you remove that version. Then `va doctor` shows `registered, but <path> no longer exists`. Run `npx verifyanything@latest setup` again to fix it. Setup changes only the command in the entry, and keeps any env vars or other settings you added to it.

To upgrade Verify Anything, run `npx verifyanything@latest setup` again. Setup installs the new version's copy, updates the managed `va` CLI launcher and any MCP entries you use, and deletes the old copy once nothing starts it. Older versions of setup wrote `npx -y verifyanything@latest mcp`. `va doctor` points those entries out, and setup replaces them with the copy.

</details>

<details>
<summary><strong>How does it relate to pstack and TesterArmy e2e?</strong></summary>

The method follows Lauren Tan's [pstack](https://github.com/cursor/plugins/tree/main/pstack) verification skills (`/create-verification-skill`, `/create-formal-verification-skill`, and their maintenance loops) and TesterArmy's [e2e](https://github.com/e2e-inc/e2e) framework. If you have those installed, the skill uses them for the lanes they cover. Verify Anything adds the parts around them: a repo survey and lane plan, a check registry with covered files, fail-first runs that restore your files, determinism comparison across runtimes, drift tracking, and the PR evidence report.

</details>

<details>
<summary><strong>Do I need Java, Lean, or Playwright installed?</strong></summary>

Only for the lanes you use. `va doctor` shows what each lane needs and the command to install it. The survey, plan, check registry, fail-first runs, determinism checks, drift, and reports need only Node.js and git.

</details>

<details>
<summary><strong>Does anything leave my machine?</strong></summary>

No. Everything runs locally. `publish` pushes evidence to your repository on github.com (the only host it supports), only when you confirm, and only the report and the artifacts you recorded. Command logs stay local because they can contain secrets, and `attach` refuses them. The report and every text artifact show credentials as `***` in common formats, not every one. Images and video are kept as they are, since va cannot read text in them. `attach` refuses files that hold credentials, such as `.env` files, keys, and `credentials.json`, and files it cannot mask, such as archives (a Playwright trace is one), databases, and PDFs. Before anything is pushed, the plan lists every file it would push and what it masked in each, so you look at each and decide. Your agent's model provider sees the tool results, under its own data policy.

</details>

## Development

```bash
npm install
npm run build
npm test
node dist/cli.js --help
```

To try a local build in your agents: `node dist/cli.js setup` registers this checkout directly.

## Credits

The verification method draws on Lauren Tan's pstack (MIT) and TesterArmy's e2e (Apache-2.0). The setup experience is modeled on [REA](https://github.com/morluto/rea). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
