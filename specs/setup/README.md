# Setup and uninstall (SetupConfig)

`va setup` adds one MCP server entry to an agent's config file, and `va uninstall` takes it out. People keep other servers, settings, and secrets in those files. This model checks that setup and uninstall never damage them, even when a run crashes or the person edits the file between runs.

Code: `src/setup/clients.ts` (`planSetup`, `planUninstall`, `applyActions`, `editJson`, `editToml`, `atomicWrite`) and `src/setup/jsonEdit.ts`.

Run it with `node scripts/tlc.mjs specs/setup`.

## What is modeled

One config file: `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`, or Claude Code's legacy `.config.json` in `~/.claude` or `$CLAUDE_CONFIG_DIR` when Claude Code reads it), `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), or `~/.cursor/mcp.json`. The three files differ in syntax, not in protocol, so the model treats a config as a map from server names to entries. The name `verifyanything` is ours. One other name stands for every other entry in the file.

An entry is one of:

- a launcher (`copy` or `local`): setup wrote it. An entry an older version of setup wrote with `npx` counts the same way. The person never writes one, so a launcher value in the file always came from setup. The code knows such an entry as setup's whichever launcher the current run uses (`isOurs` and `runsACheckout`), so the model's `Classify` ignores the run's launcher. That holds while the checkout a local entry runs is still there, or its path names the package. The model leaves out an entry whose checkout is gone: the code reads it as the person's. `ownership-by-launcher` shows what breaks when it does not.
- a tuned launcher (`copy+s` or `local+s`): setup's entry with a setting the person added to it, such as env vars or a longer timeout.
- a person value (`p1`, `p2`): the person, or another tool, wrote it.
- `Hidden`: the person wrote `verifyanything` in a form a line scanner can miss, such as a Codex inline table or a table header with a trailing comment.
- absent.

The file can be missing, readable, broken by the person (`malformed`), half written (`partial`), or hold two definitions of our server (`duplicate`).

Before its first change to a file, setup records what was there. For a file that exists, that is `<config>.va.backup`. For a file setup is about to create, it is `<config>.va.created`, which notes that there was no file and lists the folders setup makes for it. The model calls both the backup; the second holds a missing file.

Actions:

| Action | Code |
| --- | --- |
| `Plan(kind, force, launcher)` | `planSetup` or `planUninstall` reads the file and shows the plan. |
| `ApplyRead` | `applyActions` reads the file, classifies the `verifyanything` entry, and decides whether to change it. |
| `BackupStart`, `BackupFinish` | `takeFirstRecord`: the first `.va.backup` copy or `.va.created` note, through a temp file and a rename |
| `WriteStart`, `WriteFinish` | `atomicWrite`: write `<config>.va.tmp`, then rename it over the config |
| `CliRemove`, `CliAdd` | `claude mcp remove` and `claude mcp add`, used for Claude Code on a real home, after the backup. The CLI creates and owns `~/.claude.json`, so this path writes no `.va.created` note. The CLI cannot change an entry in place, so an update of setup's own entry edits the file (`relaunch`), as on the edit path. |
| `CheckRestore` | `removeEntry`: uninstall reads the file back and deletes the record only if the file matches it |
| `Readback` | the check that the file shows the server after writing |
| `Crash` | the process dies, or the person cancels at the prompt, at any step |
| `PersonSet`, `PersonDelete`, `PersonTunes`, `PersonBreaks`, `PersonFixes`, `PersonDeletesFile`, `PersonDeletesBackup` | the person edits the file, adds a setting to setup's entry, makes a typo, fixes it, deletes the file, or deletes the backup |

An update of setup's own entry to a new launcher changes the command and args and keeps the rest of the entry (`relaunch`, with `updateServer` for JSON and `tomlRelaunched` for TOML). Any other write puts setup's whole entry in place.

Uninstall writes the record's original back when every other entry is as the record has it (`removeEntry`), and for a missing original it deletes the file. Otherwise it cuts out setup's entry and keeps the record. When `ApplyRead` finds nothing to remove but a record the file already matches, a killed uninstall left it, and uninstall deletes it (`leftoverRecord`).

The person can edit while no run is active and while a run waits at the approval prompt. With `ConcurrentEdits = TRUE` they can also edit in the middle of apply.

## Properties

| Property | Kind | Meaning |
| --- | --- | --- |
| `NoClobber` | action | No setup or uninstall step changes another server's entry or a file the person broke. It changes a person's `verifyanything` entry only for `setup --force`. |
| `SetupTwiceIsOnce` | action | A setup run that follows a setup run with the same arguments leaves the file and the backup exactly as the first run left them. Crashed runs with the same arguments may happen in between. |
| `UninstallRestores` | action | When uninstall finishes, every entry other than setup's is exactly what uninstall read. Setup's entry is gone, or replaced by the person's entry that `setup --force` had replaced. |
| `UninstallRemovesEntry` | action | A finished uninstall leaves no entry setup wrote in a file it could read, whichever launcher the uninstall run uses. |
| `UninstallGivesBack` | action | When the person changed nothing but setup's entry, uninstall leaves the file exactly as setup found it, and deletes a file setup created. Through the claude CLI this holds when setup found no entry under `verifyanything`: `claude mcp remove` cannot put back an entry `setup --force` replaced, so the backup keeps it. |
| `RecordDroppedOnlyWhenRestored` | action | Setup deletes a backup or record only in a step that leaves the file equal to it, so the original always survives in the file or in the backup. |
| `NoLeftoverRecord` | action | A finished uninstall leaves no backup or record that the file already matches. |
| `BackupBeforeChange` | action | Setup changes a file the person wrote only once a whole backup of it exists, on both paths. |
| `KeepsSettings` | action | No setup step drops a setting the person added to setup's entry. Setup backs up only a file without its entry, so the setting has no other copy. Uninstall removes the entry, setting and all. |
| `BackupIsOriginal` | invariant | `.va.backup` is never a partial copy, and never holds an entry setup wrote. `.va.created` only ever records a missing file. |
| `ConfigStaysValid` | invariant | Outside a write in progress, the config is never half written and never holds two definitions of our server. |

## Configs

`SetupConfig.cfg` and `SetupConfig.cli.cfg` describe setup with every fix below in place. TLC must find no error in either.

Each other config switches one behavior back on, and its first line names the property TLC must report as broken.

| Config | Expect | What it switches on | Status |
| --- | --- | --- | --- |
| `header-ownership` | `NoClobber` | Any `[mcp_servers.verifyanything]` table counts as setup's own. `readRegistration` searched the whole table text, header included, for "verifyanything". Setup replaced a server the person wrote without `--force`. | Bug on main, fixed in #9 |
| `header-ownership-uninstall` | `UninstallRestores` | The same bug, seen from uninstall: it deleted the person's table. | Bug on main, fixed in #9 |
| `trust-plan` | `NoClobber` | Apply acts on what the plan saw. An entry added while the person reads the plan gets overwritten. | Bug on main, fixed in #12 |
| `trust-plan-cli` | `NoClobber` | The same bug on the `claude mcp` path: the planned `remove` deletes the new entry. | Bug on main, fixed in #12 |
| `miss-hidden` | `ConfigStaysValid` | The scanner misses an inline table or a commented header, and setup appends a second definition. Codex then refuses to load the file. | Bug on main, fixed in #21 |
| `backup-any-file` | `BackupIsOriginal` | The first backup is taken from whatever the file holds. When setup created the file, uninstall or a launcher change backed up setup's own entry. Now that setup records a file it creates, TLC reaches this only after the person deletes that record. | Bug on main, fixed in #13 |
| `direct-backup-copy` | `BackupIsOriginal` | The backup is copied in place. A crash mid-copy leaves a partial backup, and since a backup is only taken when none exists, no later run replaces it. | Bug on main, fixed in #13 |
| `replace-entry` | `KeepsSettings` | An update writes setup's whole entry from a template. Rerunning setup after a Node upgrade, as `va doctor` advises, dropped the env vars and other settings the person had added to the entry. | Bug on main, fixed in #97 |
| `cli-readd` | `KeepsSettings` | The same bug through the claude CLI: an update ran `claude mcp remove` and `claude mcp add`. | Bug on main, fixed in #97 |
| `cli-no-backup` | `BackupBeforeChange` | Claude Code on a real home ran `claude mcp add` with no backup of `~/.claude.json`, though the README promised a backup of every config setup edits. | Bug on main, fixed here |
| `no-restore` | `UninstallGivesBack` | Uninstall cuts its entry out and keeps the backup for good. A config came back reformatted, with a `"mcpServers": {}` setup had added, and the backups and files setup created stayed behind. | Bug on main, fixed here |
| `ownership-by-launcher` | `KeepsSettings` | Setup's entry counts as its own only under the launcher that wrote it. A local entry from a checkout whose path does not say `verifyanything`, such as a clone into `va/`, read as the person's to a run with another launcher (npx, then) or from another checkout. Setup refused it, and the `--force` it advised dropped the person's settings. | Bug on main, fixed here |
| `ownership-by-launcher-uninstall` | `UninstallRemovesEntry` | The same bug, seen from uninstall: it said "Nothing to remove." and left setup's entry in the file. | Bug on main, fixed here |
| `restore-always` | `NoClobber` | Uninstall writes the backup back even when the person changed other entries after setup. | Seeded, to prove the property can fail |
| `drop-unverified` | `RecordDroppedOnlyWhenRestored` | Uninstall deletes the backup without checking that the file matches it. | Seeded, to prove the property can fail |
| `no-leftover-cleanup` | `NoLeftoverRecord` | An uninstall killed between its restore and deleting the backup leaves the backup for good. | Seeded, to prove the property can fail |
| `miss-own-block` | `SetupTwiceIsOnce` | The scanner misses setup's own table, so each run appends another. | Seeded, to prove the property can fail |
| `direct-write` | `ConfigStaysValid` | The config is written in place instead of through a temp file and a rename. | Seeded, to prove the property can fail |
| `concurrent-edits` | `NoClobber` | Edits may land while apply runs. An edit made between apply's read and its rename is lost. | Known limit, see below |

## Bounds

Three to four runs (setup, `setup --force`, or uninstall, with either launcher), two to three person edits, one other server name, and crashes at every step. The main config explores about 411,000 distinct states in about 30 seconds.

## What this proves, and what it does not

TLC proves the model, not the TypeScript. The tests tie the model to the code: each real bug above has a test in `test/` that failed before its fix.

Not modeled:

- What a setting is. The model knows only that the person added one to setup's entry. `test/setup-update.test.ts` checks the bytes: an update changes only the command and args lines or values, adds setup's own settings the entry lacks, and keeps the person's keys, values, comments, and Codex sub-tables such as `[mcp_servers.verifyanything.env]`. TOML lets a sub-table sit anywhere in the file, after other tables or above its parent, so the model's one entry is setup's table plus all of its sub-tables. `test/setup-codex-subtables.test.ts` checks that uninstall and `setup --force` take out every one of them and nothing else, and that the result still parses.
- File syntax. The model sees entries, not bytes. Setup edits both JSON and TOML as text, so comments, key order, indentation, line endings, and number spelling stay as the person wrote them. `test/setup-properties.test.ts` (#52) checks the text level on generated files: other tables, comments, and line endings, read back with real parsers. `test/setup-json-text.test.ts` checks JSON edits on generated layouts with comments and trailing commas, and that taking setup's entry out gives back the original text. #21 fixes the TOML text bugs below this model: collapsed blank lines inside multi-line strings, deleted comments, and CRLF handling.
- File system details. #17 fixes two: the rename replaced a symlinked config with a plain file, and a `0600` config came back readable by others. A symlink whose target does not exist yet also stays a symlink: setup creates the target. A relative link is read from the folder it really sits in, as the system reads it, even when that folder is itself a link.
- Edits by another program in the middle of apply. Setup rereads the file just before it writes, but an edit that lands between that read and the rename is lost, as `concurrent-edits` shows. The window is a few milliseconds. Closing it would take a lock that the agents themselves honor.
- What `claude mcp add` does inside Claude Code. The model assumes it writes Claude Code's config file whole. Setup reads the same file Claude Code picks: the legacy `.config.json` when it has content, `.claude.json` otherwise. An empty legacy file counts only when there is no `.claude.json` to read, and an empty read-only one never counts. Setup never writes into an empty legacy file that Claude Code is not reading: the write would give it content, and Claude Code would switch to it and stop reading `.claude.json`. `test/setup-config-paths.test.ts` checks that against a stand-in `claude` that picks its file the way Claude Code 2.1.332 does. Claude Code also rewrites that file for its own state, so after uninstall it rarely matches the backup byte for byte; then uninstall keeps the backup and says where it is.
- The copy `setup --force` keeps when it replaces the person's entry and the record it already has does not hold that entry, at `<config>.va.replaced`. The model's `NoClobber` allows `--force` to replace the entry. `test/setup-force-copy.test.ts` checks that setup keeps the copy, with the config's permissions, never overwrites an earlier one, and never promises a first backup it will not take.
- Power loss. A crash here is the process dying. Setup does not `fsync`, so after power loss the file system may not keep the rename.
- Several clients in one run. Each client's file is independent, so one file covers them.
- Folders. Setup lists the folders it creates in `.va.created` and in the skill's `.verifyanything.json`, and uninstall removes them only if they are empty. `test/setup-uninstall.test.ts` checks that a home comes back with the same files, bytes, and folders. A run killed between making a folder and writing that list leaves the empty folder behind. When uninstall deletes a config's `.va.created` record while setup's skill still sits in a folder that record lists, as `va uninstall --no-skill` does for `~/.codex` and `~/.cursor`, the skill's marker takes that folder over, so the later skill uninstall removes it.
- The skill directory that setup copies. `test/setup-skill-backup.test.ts` checks that setup never deletes the person's work there: it refuses a folder with their changes, or with `--force` moves it to `skills.verify-anything.va.backup`, and uninstall puts a folder of their own back. `test/setup-skill-crash.test.ts` checks that a run killed while it deletes or replaces the folder leaves setup's whole folder or none, never files without the marker, and that runs at the same time never leave a partial copy: setup builds each copy in a work folder of its own next to the skills folder, or inside it when the folder above cannot be written, and moves an old copy aside before it deletes it.
- An entry the person writes by hand that runs this package. That covers one that names the package, such as the `npx -y verifyanything@latest mcp` entry older versions of setup wrote. It also covers Node running `<checkout>/dist/cli.js mcp`, where that checkout's `package.json` names this package. Setup treats such an entry as its own, on purpose, and uninstall removes it. Node running another package's `dist/cli.js` stays the person's. So does an entry whose checkout is gone, from a path that does not name the package: nothing on disk shows who wrote it, so setup asks for `--force` and uninstall leaves it. `test/setup-launcher-switch.test.ts` checks these cases for Cursor and Codex.

# The copy the agents start (ServerCopy)

Setup keeps a copy of this package in a per-user folder, `<data folder>/verifyanything/<version>`, and each agent's entry starts that copy with Node by full path. An agent starts its server from the repo it has open, and the npx launcher setup wrote before read that repo's `.npmrc`, which could name the code that runs. A copy setup made needs no npx and no network when the server starts. One copy serves every agent setup configures, so the agents' configs are no longer independent: this model checks the copy's life across two agents and a server the person added by hand.

Code: `src/setup/copy.ts` (`installCopy`, `removeCopy`) and `src/setup/clients.ts` (`planSetup` with `copyAction` and `copyRemovals`, `planUninstall`, `applyActions`).

Run it with `node scripts/tlc.mjs specs/setup/ServerCopy.cfg`, or with the rest of `specs/setup`.

## What is modeled

Two versions, two agents, and one server of the person's that may start a copy. Setup installs the copy of its version (built in a work folder, then renamed into place), points each agent it was asked to set up at it, then deletes the older copies no config starts. Uninstall takes setup's entries out, then deletes the copies no config starts. The plan picks the copies to delete. Apply reads the configs again before it deletes each one. Any install or config step can fail on its own, the run can die at any step, and the person can change a config while no run is active or while a run waits at the prompt.

## Properties

| Property | Kind | Meaning |
| --- | --- | --- |
| `NoDanglingEntry` | invariant | Every config, setup's entries and the person's own server, starts a copy that is in place, at every step, crashes included. |
| `UninstallLeavesNothing` | action | An uninstall of every agent that did all it planned, with no server of the person's starting a copy, leaves no copy and no work folder. |

## Configs

| Config | Expect | What it switches on |
| --- | --- | --- |
| `ServerCopy` | pass | The fixed design. |
| `register-first` | `NoDanglingEntry` | Setup writes the entries, then installs the copy. A kill in between leaves an entry that starts nothing. |
| `no-gate` | `NoDanglingEntry` | Setup writes an entry even after the copy failed to install. `applyActions` refuses it. |
| `prune-by-plan` | `NoDanglingEntry` | Setup deletes the copies its plan picked without reading the configs again. An agent setup could not update still starts the old copy. |
| `ignore-hand` | `NoDanglingEntry` | Setup counts only its own entries, and deletes a copy the person's own server starts. |
| `no-prune` | `UninstallLeavesNothing` | Uninstall never deletes the copy. |

## What this proves, and what it does not

- Which copy a config starts. The code reads it as text: a config starts a copy when it names a path inside the copy's folder, with backslashes doubled or not. On Windows a path matches written with `/` or `\`, and in any letter case. `test/setup-copy.test.ts` checks a server the person added by hand, an older copy a Codex server still starts, a copy a setup run starts from, and the Windows spellings.
- Replacing a copy of the same version. The model treats a copy as whole or absent. The code moves the old copy aside, then renames the new one in. If that rename fails, it puts the old copy back. A run killed between the two leaves the old copy aside, and the next run puts it back while a config names its place, or deletes it otherwise. A planned delete leaves a folder that is no longer a copy setup made. `test/setup-copy.test.ts` checks each.
- The files in a copy. `installCopy` checks the copy against the hash of the files it read before the rename, and setup replaces a copy whose files changed. `test/setup-copy.test.ts` starts the server from the copy and lists its tools, from a repo whose `.npmrc` names a dead registry and loads a file of the repo's. `test/e2e/tarball.e2e.ts` does the same from setup run through npx and from a project's `node_modules`, after that `node_modules` is gone.
- Two setup runs at the same time. Each run builds its copy in a work folder of its own and renames it into place, but one run could delete a copy the other just registered. The model runs one at a time.
- A config setup cannot read, such as one with no read permission. It may start any copy, so setup and uninstall then delete none. `test/setup-copy.test.ts` checks both the plan and apply.
- Who can change the copy. The model assumes only this user can. Setup makes the copy's folders for this user alone, and refuses a place where a folder on the way can be changed by another user (owned by someone other than this user or root; writable by others without the sticky bit; or group-writable when someone else may be in the group, which a private group, as Ubuntu gives each user, is not). Otherwise another user could swap the script the agents start.
- Configs of agents setup does not know. Setup reads the configs of Claude Code (both its files), Codex, and Cursor. A copy that only another agent's config starts is deleted once none of those name it.
