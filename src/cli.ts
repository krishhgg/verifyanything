#!/usr/bin/env node
import { parseArgs, type ParseArgsConfig } from "node:util";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { surveyRepo } from "./core/survey.js";
import { planVerification, writePlan } from "./core/plan.js";
import { performAffected } from "./core/affected.js";
import { applyInit, reviewInit } from "./core/initState.js";
import { allCurrent, loadRegistry, MAX_REPEAT, MAX_TIMEOUT_SECONDS, removeCheck, runAndRecord, syncCheck, upsertCheck, verificationDrift } from "./core/checks.js";
import { checkCanFail, recoverInterruptedBreak, type Edit } from "./core/canFail.js";
import { checkDeterminism, MAX_TIMES } from "./core/determinism.js";
import { currentRunId, gatePassed, recordArtifact, recordNote, startRun, type CheckEntry } from "./core/evidence.js";
import { buildReport, closeLine } from "./core/report.js";
import { planPublish, publishEvidence } from "./core/publish.js";
import { runDoctor } from "./core/doctor.js";
import { hasWindowsOnlyQuoting, shellJoin } from "./core/exec.js";
import { runFormal } from "./core/formal.js";
import { GitReadError, repoRoot } from "./core/git.js";
import { splitGlobList } from "./core/glob.js";
import { LANES, type Lane } from "./core/types.js";
import {
  applyActions,
  CLIENT_IDS,
  cliName,
  clientStatus,
  ignoredAgentVariables,
  makeContext,
  packageVersion,
  planSetup,
  planUninstall,
  resolveHome,
  sharedSkillInstalled,
  type ActionResult,
  type ClientId,
  type ClientStatus,
  type LauncherMode,
} from "./setup/clients.js";
import {
  bold,
  dim,
  formatAffected,
  formatCanFail,
  formatRecovery,
  formatCheckEntry,
  formatChecks,
  formatDeterminism,
  formatDoctor,
  formatDrift,
  formatFormalItem,
  formatFormalSummary,
  formatPlan,
  formatSetupPlan,
  formatSetupResults,
  formatSurvey,
  errorLabel,
  green,
  onStderr,
  show,
  showAll,
  showLines,
  yellow,
} from "./format.js";

const HELP = `Verify Anything ${packageVersion()}
Point your coding agent at any repo. It sets up the checks that prove a change works, runs them, and brings back proof.

Connect your agent
  va setup                 choose agents, review the plan, approve (installs the skill and va CLI launcher)
      [--client claude-code|codex|cursor|gemini-cli]... [--all-detected]   which agents, without the questions
      [--mcp]              also register the optional MCP server (default: off; existing entries still update)
      [--no-mcp]           do not register or update any MCP server entry
      [--no-skill]         with --mcp: register the MCP server only (same as --skill false)
      [--dry-run]          show the plan and write nothing
      [--yes]              apply without asking (-y)
      [--force]            replace an MCP entry, CLI launcher, or skill folder that setup did not create
      [--launcher auto|copy|local]   what va starts: a copy setup keeps (copy) or this package where it is
                           (local). Default auto: local for a checkout, copy otherwise
      [--home <dir>]       act on this folder as the home directory instead of yours (or set VA_HOME)
  va uninstall             remove what setup added
      [--client <id>]... [--all-detected] [--dry-run] [--yes] [--home <dir>]
      [--no-skill]         remove the MCP server only and keep the skill and CLI launcher (same as --skill false)
      [--no-mcp]           remove the skill (and CLI launcher if unused) and keep the MCP server
  va doctor [repo] [--home <dir>]   which verification tools are ready, and how to install the rest
  va mcp                   run the MCP server on stdio (agents start this for you)
  va version               print the version (also va --version or va -v)

Understand a repo
  va init [repo] [--dry-run | --yes [--plan fingerprint]] [--github] [--prepare "instructions"] [--covers glob]... [-- command...]
      Review and install a project verification command and instructions. Runs no project code.
      --github adds a workflow for locked npm projects [--node-version x.y.z]
      or Python [--python-version x.y.z --requirements file]. Branch rules stay unchanged.
  va init [repo] --undo [--dry-run | --yes [--plan fingerprint]]
      Undo the last project setup in this checkout if its files still match.
  va survey [repo]         what a user touches, how it runs, existing tests, risky code
  va plan [repo] [--write]   verification lanes with tools and steps; --write saves .verify/PLAN.md

Checks (.verify/checks.json)
  va checks                list checks, whether each was seen failing, and drift
  va checks add <id> --lane <lane> [--covers glob]... [--proves text] [--sync] -- <command>
      --covers takes repo-relative globs, such as src/** or src/**/*.{ts,tsx}. Repeat it, or separate globs with commas.
      [--description text]   a note kept with the check in the registry
      [--bounds text]        for a formal check: the bounds it checks (shown next to results in reports)
      [--skill <dir>]      the project-local skill that explains the check
      [--timeout seconds]  default 600
      [--expect regex]     the failure the check exists to report; can-fail requires it in the broken output
      [--reproduces "<finding>"]  a check that fails until a bug is fixed; can-fail then takes a candidate fix
      --sync records HEAD as the commit the check last matched.
  va checks rm <id>
  va checks sync <id> [--ref HEAD]
  va run [--check id] [-- command]           run and keep the output as evidence
      [--name text]        the label the report shows (default: the check id or the command)
      [--repeat n]         run n times to measure pass rate and flag flakiness (default 1; fails if runs fail or disagree, or if a repro check fails to reproduce every time)
      [--timeout seconds]  default 600
  va affected [--base main] [--run] [--strict]   checks whose covered files changed
      --run exits 1 if no checks are registered or a check fails. Check unmapped paths separately.
      --strict requires a comparable registry, unchanged base checks and explicit coverage. No selection, no tests or a reproduced bug fails it.
  va drift [--strict]                        checks whose code changed since they were confirmed
      --strict exits 1 unless at least one check is registered and every check is in sync and was seen failing on the code it covers now.

Proof
  va can-fail --check id --edit file --find text --replace text [--all]
  va can-fail --check id --patch break.diff
  va can-fail --check id --against main [--keep glob]...   bug fix: the new test fails on the base code (tracked files only)
  va can-fail --check id --against main --times 2 --expect "failure text"   compare a failure here with the base
      [--describe text]    what the break does, in plain words; the proof record and the report show it
      [--name text] [--timeout seconds]
      [--expect regex]     the broken output must match it, and the check's own expect too, or the verdict is wrong-reason
      [--times n]          run each side n times; runs that disagree make the verdict flaky
      -- <command> in place of --check runs a command that is not registered.
      --all replaces every match of --find instead of requiring exactly one.
      --keep: files --against leaves as they are now (default: test files, and dependency and test-runner files such as package.json). .verify/ always stays as it is.
  va same [--times 3] [--match regex] [--against ref] -- <command>   [--also "<other command>"]
      [--against ref]      also run in a clean temporary worktree at this ref and compare outputs (differential testing)
      [--ignore regex]...  drop matching lines (timings, PIDs) before comparing
      [--file path]...     also compare these files, which the command writes, after each run (a relative path starts at the current folder)
      [--stderr]           compare stderr too
      [--expect-exit code]  the exit code every run must end with (default 0), for a command that fails on purpose
      [--name text] [--timeout seconds]
  va formal [path]...                        run TLA+ / TLC configs (default: specs/), including seeded-bug expect headers
      [--runner auto|java|docker]  how to run TLC (default auto: Java 11+, else Docker)
      [--workers auto|N]           TLC worker threads (default auto)
      [--timeout seconds]          per-config timeout (default 600)
      [--no-download]              refuse to download tla2tools.jar if not already cached
  va attach <file> --label text [--feature id] [--proves text]
  va note <text> [--kind not-verified|finding|note]   default not-verified, which the report lists as a gap
  va report [--not-verified text]... [--finding text]... [--base ref] [--run id] [--close]   PR-ready Markdown
      --base compares test and check files against this ref instead of the default base branch.
      --close starts a fresh evidence run after writing the report, if the run reported is the current one.
  va publish [--remote origin] [--base ref] [--run id]   show what would be pushed to a GitHub branch so images render in the PR
      --yes --plan fingerprint   push it, only if the evidence still matches the plan va publish showed
      Publishing a run again adds a commit on top of the earlier push.
  va new-run                                 start a fresh evidence run
  va restore [--original | --keep]           put files back after an interrupted can-fail
      A file that changed while the break was on disk is left as it is until you choose:
      --original puts back what it held before the run, --keep keeps it as it is now.
      [--force-stale file]   a lock file or check-run record an error named, whose process you know is gone
                             (a stopped container or another machine): va checks the backups, then restores.

Every command but va mcp takes --repo <path> (default: the git root of the current directory) and --json,
before or after the command name. Add --help to a command to see its lines alone.
Lanes: ${LANES.join(", ")}.
`;

// Set from the command line before any parsing, so a usage error is JSON too when --json is given.
let jsonErrors = false;

/** Thrown by die once the error is written, so main stops there and the top-level catch lets it pass. */
class Stop extends Error {}

/**
 * Writes the error and sets the exit code. Node then exits once stdout and stderr are drained. A pipe
 * holds 64 KiB, and process.exit() drops whatever the pipe has not taken yet, so a long error would reach
 * an agent's shell cut off, JSON that does not parse, and its next step lost.
 */
function reportError(msg: string, code: number): void {
  if (jsonErrors) write(JSON.stringify({ error: msg }, null, 2) + "\n");
  if (!process.stderr.destroyed) process.stderr.write(`${errorLabel()} ${msg}\n`);
  process.exitCode = code;
}

function die(msg: string, code = 2): never {
  reportError(msg, code);
  throw new Stop(msg);
}

/**
 * A reader that stops early, as `va report | head -1` does, closes the pipe, and the next write fails with
 * EPIPE. The rest of the output is dropped and the command still finishes, so a can-fail run puts its
 * files back and a run keeps its evidence, with the exit code it would have had.
 */
function quietOnClosedPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE" && e.code !== "ERR_STREAM_DESTROYED") throw e;
    stream.destroy();
  });
}

/** Writes to stdout, unless the reader has closed it. */
function write(text: string): void {
  if (!process.stdout.destroyed) process.stdout.write(text);
}

function out(value: unknown, asJson: boolean, human: () => string): void {
  write((asJson ? JSON.stringify(value, null, 2) : human()) + "\n");
}

/**
 * Whether a run fails the gate. A repro check passes the gate only while it shows the bug. Once it passes,
 * the bug looks fixed, and it fails the gate until someone clears `reproduces` and proves it again: left
 * in the gate, it would keep passing when the bug came back. The skill's repro wrapper does the same.
 */
function failsGate(e: CheckEntry): boolean {
  return !gatePassed(e);
}

function repoFrom(values: { repo?: string }, positional?: string): string {
  try {
    return repoRoot(values.repo ?? positional ?? process.cwd());
  } catch (e) {
    // git refusing the repository is no mistake in the path, and --repo would not help.
    if (e instanceof GitReadError) throw e;
    die(`${(e as Error).message} Pass --repo <path to the repo>, or run va from inside it.`);
  }
}

/**
 * Parses a command's flags. A command takes at most `positionals` plain words (default none); any other
 * word is an error, since a command that ignored it would act on something the person did not ask for.
 * `hint` adds what to type instead for a word the command cannot use. It gets the word, and the name of the
 * option right before it, if any.
 */
function parse<T extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: T,
  opts: { positionals?: number; hint?: (word: string, afterOption?: string) => string | undefined } = {},
) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { repo: { type: "string" }, json: { type: "boolean" }, ...options }, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    const unknown = /^Unknown option '([^']+)'/.exec((e as Error).message);
    die(unknown ? `Unknown option "${unknown[1]}". Run va help to see the flags each command takes.` : (e as Error).message);
  }
  const extra = parsed.positionals[opts.positionals ?? 0];
  if (extra !== undefined) {
    const tokens = parsed.tokens as { kind: string; name?: string }[];
    const at = tokens.indexOf(tokens.filter((t) => t.kind === "positional")[opts.positionals ?? 0]!);
    const before = tokens[at - 1];
    const hint =
      opts.hint?.(extra, before?.kind === "option" ? before.name : undefined) ??
      ("client" in options && CLIENT_IDS.includes(extra as ClientId) ? `Did you mean --client ${extra}?` : "remote" in options && !extra.startsWith("-") ? `Did you mean --remote ${extra}?` : undefined);
    die(`Unexpected argument "${extra}".${hint ? ` ${hint}` : ""}`);
  }
  return parsed;
}

/** A flag's value as a whole number from 1 to `max`, or a usage error that says what to type. */
function wholeNumber(flag: string, value: string | undefined, max: number, unit: string, example: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\s*\d+\s*$/.test(value) || n < 1 || n > max) die(`${flag} must be a whole number${unit} from 1 to ${max}, such as ${example}.`);
  return n;
}

/** --timeout in seconds. setTimeout holds at most 2^31-1 ms; past that, Node fires it after 1 ms. */
const timeoutFlag = (value: string | undefined): number | undefined => wholeNumber("--timeout", value, MAX_TIMEOUT_SECONDS, " of seconds", 600);

/** The hint for a stray word in a command that runs another command after --. */
const afterDashDash = (example: string) => (): string => `Put the command after --, as in ${example}.`;

function splitDashDash(args: string[]): { before: string[]; after: string[] } {
  const i = args.indexOf("--");
  return i === -1 ? { before: args, after: [] } : { before: args.slice(0, i), after: args.slice(i + 1) };
}

async function cmdInit(args: string[]): Promise<void> {
  const { before, after } = splitDashDash(args);
  const { values, positionals } = parse(before, {
    "dry-run": { type: "boolean" }, yes: { type: "boolean" }, undo: { type: "boolean" }, plan: { type: "string" },
    prepare: { type: "string" }, covers: { type: "string", multiple: true },
    github: { type: "boolean" }, "node-version": { type: "string" }, "python-version": { type: "string" }, requirements: { type: "string" },
  }, { positionals: 1, hint: afterDashDash("va init --dry-run -- npm test") });
  if (before.length !== args.length && !after.length) die("Give a project command after --.");
  if (values.repo !== undefined && positionals.length) die("Give the project path once, either by itself or with --repo.");
  if (values["dry-run"] && values.yes) die("Choose either --dry-run or --yes.");
  const nodeVersion = values["node-version"];
  const pythonVersion = values["python-version"];
  if (values.undo && (values.github || after.length || values.prepare !== undefined || values.covers)) die("Use --undo without setup instructions, covers, --github or a command.");
  if (!values.github && (nodeVersion !== undefined || pythonVersion !== undefined || values.requirements !== undefined)) die("Use the runtime and requirements options with --github.");
  if (nodeVersion !== undefined && pythonVersion !== undefined) die("Choose either --node-version or --python-version.");
  if (values.requirements !== undefined && pythonVersion === undefined) die("Use --requirements with --python-version.");
  if (values.plan !== undefined && (!values.yes || !/^[a-f0-9]{64}$/.test(values.plan))) die("Use --yes --plan with the fingerprint from --dry-run.");
  const repo = repoFrom(values, positionals[0]);
  const opts = { command: after, prepare: values.prepare, covers: values.covers, undo: values.undo,
    github: values.github, nodeVersion, pythonVersion, requirements: values.requirements };
  const json = Boolean(values.json);
  try {
    const { preview, pending } = values.yes ? applyInit(repo, opts, values.plan) : reviewInit(repo, opts);
    const interactive = !json && !values["dry-run"] && !values.yes && process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
    const status = preview.blockers.length ? "blocked" : values["dry-run"] ? "preview" : !pending ? "up_to_date" : "needs_confirmation";
    const summary = () => showLines([
      `Project: ${repo}`, ...preview.changes.map((c) => c.diff), ...preview.notes,
      ...preview.blockers.map((b) => `Blocked: ${b}`),
    ].join("\n\n"));
    if (status !== "needs_confirmation" || (!interactive && !values.yes)) {
      out({ status, ...preview }, json, () => [
        summary(), status === "up_to_date" ? "Already up to date." : "No files changed.",
        ...(status === "needs_confirmation" ? ["Review these changes and rerun with --yes to apply."] : []),
      ].join("\n\n"));
      if (status === "blocked" || status === "needs_confirmation") process.exitCode = 1;
      return;
    }
    if (interactive) {
      const p = await import("@clack/prompts");
      write(summary() + "\n\n");
      const ok = await p.confirm({ message: values.undo ? "Undo these project changes?" : "Apply these project changes?", initialValue: false });
      if (p.isCancel(ok) || !ok) return cancelled(p.cancel);
    }
    const result = values.yes ? preview : applyInit(repo, opts, preview.fingerprint).preview;
    out({ status: values.undo ? "undone" : "applied", ...result }, json, () => showLines([
      values.undo ? "Undid the last project setup." : "Set up verification in this project.",
      ...result.changes.map((c) => `  ${c.action} ${c.path}`), ...result.notes,
      ...(values.undo ? [] : ["Review and commit the project files so teammates get the same checks."]),
    ].join("\n")));
  } catch (error) {
    const message = (error as Error).message;
    out({ status: "blocked", blockers: [message], changes: [] }, json, () => showLines(`Blocked: ${message}`));
    process.exitCode = 1;
  }
}

async function cmdSetup(args: string[], uninstall: boolean): Promise<void> {
  const { values } = parse(args, {
    client: { type: "string", multiple: true },
    "all-detected": { type: "boolean" },
    mcp: { type: "boolean" },
    "no-mcp": { type: "boolean" },
    skill: { type: "string" },
    "no-skill": { type: "boolean" },
    "dry-run": { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    force: { type: "boolean" },
    launcher: { type: "string" },
    home: { type: "string" },
  });
  if (values.mcp && values["no-mcp"]) die("Pass --mcp or --no-mcp, not both.");
  const launcher = (values.launcher ?? "auto") as LauncherMode;
  if (values.launcher === "npx") {
    die("--launcher npx is gone: npx reads the .npmrc of the repo the agent has open, so a repo could choose the code that runs as the server. Leave out --launcher, and setup installs a copy of itself that the agents start with Node.");
  }
  if (!["auto", "copy", "local"].includes(launcher)) die("--launcher must be auto, copy, or local");
  let ctx: ReturnType<typeof makeContext>;
  try {
    ctx = makeContext({ home: values.home, launcher });
  } catch (e) {
    die((e as Error).message);
  }
  const statuses = clientStatus(ctx);
  const ignored = ignoredAgentVariables(ctx);
  // Said first, so a person who set CODEX_HOME, CLAUDE_CONFIG_DIR, or GEMINI_CLI_HOME knows why setup writes into the stand-in home instead.
  const joinList = (items: string[]): string => (items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`);
  const homeNote = ignored.length ? dim(`${ctx.home} is a stand-in home, so setup ignores ${joinList(ignored)} and changes nothing outside it.`) : undefined;
  for (const c of values.client ?? []) if (!CLIENT_IDS.includes(c as ClientId)) die(`Unknown client "${c}". Use one of: ${CLIENT_IDS.join(", ")}.`);
  let clients = new Set<ClientId>((values.client ?? []) as ClientId[]);
  if (values["all-detected"]) for (const s of statuses) if (s.detected) clients.add(s.id);
  const skill = values.skill?.toLowerCase();
  if (skill !== undefined && !["true", "false", "yes", "no", "on", "off", "1", "0"].includes(skill)) die(`--skill must be true or false, not ${JSON.stringify(values.skill)}.`);
  const withSkill = !(values["no-skill"] || ["false", "no", "off", "0"].includes(skill ?? ""));
  let mcpMode: boolean | undefined = values.mcp ? true : values["no-mcp"] ? false : undefined;
  const mcpChosen = Boolean(values.mcp || values["no-mcp"]);
  if (uninstall && !withSkill && mcpMode === false) die("Nothing to remove: leave out --no-skill or --no-mcp.");
  if (!uninstall && !withSkill && mcpMode === false) die("Nothing to install: leave out --no-skill or pass --mcp to register the MCP server.");
  const command = `${cliName()} ${uninstall ? "uninstall" : "setup"}`;
  const interactive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY && !values.json && !values.yes && clients.size === 0 && !values["all-detected"];

  if (interactive) {
    const p = await import("@clack/prompts");
    p.intro(uninstall ? "Verify Anything: remove" : "Verify Anything setup");
    if (homeNote) p.log.info(homeNote);
    // Uninstall also offers the skill setup put in ~/.agents/skills for other agents, when it is there.
    const shared = uninstall && withSkill && sharedSkillInstalled(ctx);
    // What uninstall has to do for an agent: setup's entry, a config that may hold it but cannot be
    // edited (the plan says why, and the run fails as with --yes), or setup's skill.
    const blockedConfig = (s: ClientStatus): boolean => s.registration === "unreadable" || s.registration === "uneditable";
    const skillLeft = (s: ClientStatus): boolean => uninstall && withSkill && s.skill === "ours";
    const mcpLeft = (s: ClientStatus): boolean => uninstall && mcpMode !== false && (s.registration === "ours" || blockedConfig(s));
    const selected = await p.multiselect<ClientId | "agents">({
      message: uninstall ? "Remove Verify Anything from which agents?" : "Which agents should get Verify Anything?",
      options: [
        ...statuses.map((s) => ({
          value: s.id as ClientId | "agents",
          label: s.label,
          hint: [
            s.detected ? "detected" : "not detected",
            s.skill === "ours" ? "skill installed" : "",
            s.registration === "ours" ? "MCP registered" : "",
            uninstall && mcpMode !== false && blockedConfig(s) ? "config needs a fix" : "",
          ]
            .filter(Boolean)
            .join(", "),
        })),
        ...(shared ? [{ value: "agents" as const, label: "Other agents (~/.agents/skills)", hint: "skill installed" }] : []),
      ],
      // Setup starts with every agent found on this machine selected, so Enter sets them up. Uninstall
      // starts with every agent that still has something of setup's, so Enter removes all of it.
      initialValues: [
        ...statuses.filter((s) => (uninstall ? mcpLeft(s) || skillLeft(s) : s.registration === "ours" || s.skill === "ours" || s.detected)).map((s) => s.id),
        ...(shared ? ["agents" as const] : []),
      ],
      required: false,
    });
    if (p.isCancel(selected)) {
      cancelled(p.cancel);
      return;
    }
    const removeShared = selected.includes("agents");
    clients = new Set(selected.filter((c): c is ClientId => c !== "agents"));
    if (!uninstall && !mcpChosen && clients.size > 0) {
      const existingMcpCount = [...clients].filter((id) => {
        const st = statuses.find((s) => s.id === id);
        return Boolean(st?.refreshableMcp);
      }).length;
      const allExistingMcp = existingMcpCount === clients.size;
      const mixedExistingMcp = existingMcpCount > 0 && !allExistingMcp;
      const mcpAnswer = await p.confirm({
        message: !withSkill
          ? "Register the optional MCP server for these agents?"
          : mixedExistingMcp
            ? "Also register the optional MCP server for the new agents (existing MCP entries still update)?"
            : allExistingMcp
              ? "Also register the optional MCP server (all selected agents already have it)?"
              : "Also register the optional MCP server (not needed — agents use the va CLI and skill directly)?",
        initialValue: !withSkill || allExistingMcp,
      });
      if (p.isCancel(mcpAnswer)) {
        cancelled(p.cancel);
        return;
      }
      // For mixed selections, declining leaves mcpMode undefined (refresh-only) so existing MCP entries still
      // update without adding MCP to newly selected agents — matching non-interactive default setup.
      mcpMode = withSkill && mixedExistingMcp && !mcpAnswer ? undefined : mcpAnswer;
    }
    const actions = uninstall
      ? planUninstall(ctx, [...clients], { agents: removeShared, skill: withSkill, mcp: mcpMode !== false })
      : planSetup(ctx, { clients: [...clients], skill: withSkill, mcp: mcpMode, force: values.force });
    if (!actions.length) {
      p.outro("Nothing to change.");
      return;
    }
    p.note(formatSetupPlan(actions), "Planned changes");
    // A blocked change cannot be made, so the run fails, as it does with --yes.
    if (actions.some((a) => a.blocked)) process.exitCode = 1;
    if (values["dry-run"]) {
      p.outro("Dry run: nothing was written.");
      return;
    }
    if (actions.every((a) => a.upToDate || a.blocked)) {
      p.outro(actions.some((a) => a.blocked) ? "Some changes are blocked; see above." : "Everything is already set up.");
      return;
    }
    const ok = await p.confirm({ message: "Apply these changes?", initialValue: true });
    if (p.isCancel(ok) || !ok) {
      cancelled(p.cancel);
      return;
    }
    const results = applyActions(ctx, actions);
    p.note(formatSetupResults(results), "Results");
    // As with --yes: a change that failed fails the run.
    if (!results.every((r) => r.ok)) process.exitCode = 1;
    const failed = failedLine(results);
    const changed = results.filter((r) => r.ok && !noChange(r));
    const labels = [...new Set(changed.filter((r) => CLIENT_IDS.includes(r.action.client as ClientId)).map((r) => statuses.find((s) => s.id === r.action.client)?.label))].filter(Boolean);
    const skillConnected = results.some((r) => r.ok && r.action.kind === "install-skill" && CLIENT_IDS.includes(r.action.client as ClientId));
    const connected = skillConnected || results.some((r) => r.ok && r.action.kind === "register-mcp" && CLIENT_IDS.includes(r.action.client as ClientId));
    const lines = [failed];
    if (uninstall) {
      // "Done" only when nothing failed, and a restart only for an agent that changed.
      if (changed.length) lines.push(`${failed ? "" : "Done. "}Restart ${labels.join(", ") || "your agents"}.`);
    } else if (skillConnected) {
      lines.push(
        `Restart ${labels.join(", ") || "your agent"}, open a repo, and ask:\n  "Use the verify-anything skill to set up verification for this repo and show me the proof."\nLater, on any change:\n  "Use the verify-anything skill to verify this change against main and write the PR evidence report."`,
      );
    } else if (connected) {
      lines.push(
        `Restart ${labels.join(", ") || "your agent"}, open a repo, and ask:\n  "Set up verification for this repo with verifyanything and show me the proof."\nLater, on any change:\n  "Verify this change with verifyanything and put the evidence in the PR."`,
      );
    } else if (clients.size === 0) {
      // Pressing Space helps only when no agent was selected; a selected agent that failed is named above.
      lines.push(agentsSkillLine(results), `No agent selected. To set up an agent, run ${command} again and press Space on the agent before Enter.`);
    } else lines.push(agentsSkillLine(results));
    p.outro(lines.filter(Boolean).join("\n") || "Nothing changed.");
    return;
  }

  if (!uninstall && !withSkill && mcpMode !== true) {
    die("Nothing to install: setup defaults to the skill and va CLI. Pass --mcp to register the MCP server, or leave out --no-skill.");
  }
  if (clients.size === 0 && !uninstall && !withSkill) die("Nothing selected. Pass --client <id> or --all-detected.");
  const actions = uninstall
    ? // Naming no agent removes everything setup added, the skill in ~/.agents/skills too.
      values.client || values["all-detected"]
      ? planUninstall(ctx, [...clients], { skill: withSkill, mcp: mcpMode !== false })
      : planUninstall(ctx, CLIENT_IDS, { agents: true, skill: withSkill, mcp: mcpMode !== false })
    : planSetup(ctx, { clients: [...clients], skill: withSkill, mcp: mcpMode, force: values.force });
  const nothing = uninstall ? "Nothing to remove." : "Nothing to change.";
  if (values["dry-run"] || !values.yes) {
    const status = values["dry-run"] ? "planned" : "needs_confirmation";
    const pending = actions.some((a) => !a.upToDate && !a.blocked);
    const next = values["dry-run"]
      ? dim("Dry run: nothing was written.")
      : pending
        ? `Rerun with ${bold("--yes")} to apply, or run ${bold(command)} in a terminal to choose interactively.`
        : actions.some((a) => a.blocked)
          ? "Nothing can change until the blocked lines above are fixed."
          : actions.length
            ? "Everything is already set up."
            : undefined;
    // With no agent named, setup only installs the skill for other agents. Say how to connect the ones it found.
    const noAgent = !uninstall && clients.size === 0 ? pickAgentLine(statuses, false) : undefined;
    out({ status, actions, clients: statuses, ignoredVariables: ignored }, Boolean(values.json), () =>
      [...(homeNote ? [homeNote, ""] : []), actions.length ? formatSetupPlan(actions) : nothing, ...(noAgent ? ["", noAgent] : []), ...(next ? ["", next] : [])].join("\n"),
    );
    // Exits 1 when changes wait for --yes, or when a blocked change could not be made even with it.
    if ((!values["dry-run"] && pending) || actions.some((a) => a.blocked)) process.exitCode = 1;
    return;
  }
  const results = applyActions(ctx, actions);
  out({ status: results.every((r) => r.ok) ? "applied" : "partial", results, ignoredVariables: ignored }, Boolean(values.json), () =>
    [...(homeNote ? [homeNote, ""] : []), results.length ? `${formatSetupResults(results)}\n\n${closingLine(results, uninstall, statuses, clients.size === 0)}` : nothing].join("\n"),
  );
  if (!results.every((r) => r.ok)) process.exitCode = 1;
}

/** Ends an interactive run the person cancelled or declined. Nothing was applied, so it exits 1 as needs_confirmation does. */
function cancelled(cancel: (message: string) => void): void {
  cancel("No changes made.");
  process.exitCode = 1;
}

function failedLine(results: ActionResult[]): string | undefined {
  const failed = results.filter((r) => !r.ok).length;
  if (!failed) return undefined;
  return failed === 1 ? "1 change failed. Fix what the fail line says, then rerun." : `${failed} changes failed. Fix what the fail lines say, then rerun.`;
}

/** Said when setup installed the skill to ~/.agents/skills, which only agents that read that folder use. */
function agentsSkillLine(results: ActionResult[]): string | undefined {
  return results.some((r) => r.ok && !r.action.upToDate && r.action.client === "agents" && r.action.kind === "install-skill")
    ? "The skill is in ~/.agents/skills, for agents that read skills from there."
    : undefined;
}

/** How to set up an agent, for a setup run that named none. */
function pickAgentLine(statuses: ClientStatus[], applied: boolean): string {
  const found = statuses.filter((s) => s.detected).map((s) => s.label);
  const lead = applied
    ? "No agent selected, so the skill went only to ~/.agents/skills."
    : "No agent selected, so setup will install the skill only to ~/.agents/skills.";
  return found.length
    ? `${lead} To set up ${found.join(", ")}, rerun with ${bold("--all-detected")}, or pick one with ${bold("--client <id>")}.`
    : `${lead} To set up an agent, rerun with ${bold(`--client ${CLIENT_IDS.join("|")}`)}.`;
}

/** True when an ok action made no on-disk change (already current, already gone, skipped, or intentionally kept). */
function noChange(r: ActionResult): boolean {
  return Boolean(r.action.upToDate) || /^(?:kept:|skipped:|already |nothing to put back)/.test(r.message);
}

/** The last thing setup or uninstall prints: what to do now, based on what actually happened. */
function closingLine(results: ActionResult[], uninstall: boolean, statuses: ClientStatus[], noAgentSelected: boolean): string {
  const lines = [failedLine(results)];
  const changed = results.filter((r) => r.ok && !noChange(r));
  const agentChanged = changed.some((r) => CLIENT_IDS.includes(r.action.client as ClientId));
  const launcherRes = !uninstall ? results.find((r) => r.ok && r.action.kind === "install-launcher") : undefined;
  if (!uninstall && changed.length) {
    if (launcherRes) lines.push(`va CLI launcher: ${launcherRes.action.path}`);
    if (noAgentSelected && !agentChanged) lines.push(agentsSkillLine(results), pickAgentLine(statuses, true));
    else lines.push("Restart your agents so they load the change.");
  } else if (changed.length) {
    lines.push("Restart your agents so they load the change.");
  }
  return lines.filter(Boolean).join("\n") || "Everything is already set up.";
}

/**
 * The help lines for one command: lines starting with `va <command>`, the indented lines under them, and
 * the lines that apply to every command. Empty when no line names the command.
 */
function commandHelp(command: string): string {
  const out: string[] = [];
  let inside = false;
  for (const line of HELP.split("\n")) {
    if (/^ {2}va /.test(line)) inside = line.startsWith(`  va ${command} `) || line === `  va ${command}`;
    else if (!/^ {4,}\S/.test(line)) inside = false;
    if (inside) out.push(line);
  }
  if (!out.length) return "";
  const footer = HELP.split("\n").filter((l) => l.startsWith("Every command") || l.startsWith("before or after") || (command === "checks" && l.startsWith("Lanes:")));
  return [...out, "", ...footer].join("\n");
}

/** Prints the help, or one command's, as text or as a JSON document with --json. */
function printHelp(command?: string): void {
  const text = command ? commandHelp(command) : HELP.trimEnd();
  if (!text) die(`Unknown command "${command}". Run va --help.`);
  out({ help: text }, jsonErrors, () => text);
}

/** Flags of any command that take a value, so the word after one is never read as the checks subcommand. */
const VALUE_FLAGS = new Set(["--repo", "--lane", "--covers", "--proves", "--bounds", "--description", "--skill", "--timeout", "--expect", "--reproduces", "--ref"]);

async function main(argv: string[]): Promise<void> {
  jsonErrors = splitDashDash(argv).before.includes("--json");
  // The help says every command takes --repo and --json, so they may also come first, as in `va --json survey`.
  const global: string[] = [];
  let first = 0;
  for (; first < argv.length; first++) {
    const arg = argv[first]!;
    if (arg === "--json" || arg.startsWith("--repo=")) global.push(arg);
    else if (arg === "--repo" && first + 1 < argv.length) global.push(arg, argv[++first]!);
    else break;
  }
  const [cmd, ...after] = argv.slice(first);
  const rest = [...global, ...after];
  const flags = splitDashDash(rest).before;
  if (cmd !== undefined && cmd !== "help" && !cmd.startsWith("-") && (flags.includes("--help") || flags.includes("-h"))) return printHelp(cmd);
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h": {
      // `va help checks` prints the help for checks.
      const topic = cmd === "help" ? flags.find((a, i) => !a.startsWith("-") && !VALUE_FLAGS.has(flags[i - 1]!)) : undefined;
      return printHelp(topic);
    }
    case "--version":
    case "-v":
    case "version":
      out({ version: packageVersion() }, jsonErrors, () => packageVersion());
      return;
    case "mcp": {
      // Each tool call names its repo, or the server uses the folder the agent started it in. The server
      // handles its own closed pipe.
      if (rest.length) die("va mcp takes no flags. Each tool call names the repo it acts on; without one, the server uses the folder the agent started it in.");
      const { runMcpServer } = await import("./mcp/server.js");
      await runMcpServer();
      return;
    }
    case "setup":
      return cmdSetup(rest, false);
    case "init":
      return cmdInit(rest);
    case "uninstall":
      return cmdSetup(rest, true);
    case "doctor": {
      const { values, positionals } = parse(rest, { home: { type: "string" } }, { positionals: 1 });
      const repo = repoFrom(values, positionals[0]);
      let home: string;
      try {
        home = resolveHome(values.home).home;
      } catch (e) {
        die((e as Error).message);
      }
      const report = runDoctor(repo, { home });
      out(report, Boolean(values.json), () => formatDoctor(report));
      return;
    }
    case "survey": {
      const { values, positionals } = parse(rest, {}, { positionals: 1 });
      const s = surveyRepo(repoFrom(values, positionals[0]));
      out(s, Boolean(values.json), () => formatSurvey(s));
      return;
    }
    case "plan": {
      const { values, positionals } = parse(rest, { write: { type: "boolean" } }, { positionals: 1 });
      const repo = repoFrom(values, positionals[0]);
      const plan = planVerification(surveyRepo(repo));
      let written: string | undefined;
      if (values.write) {
        try {
          written = writePlan(repo, plan);
        } catch (e) {
          die((e as Error).message);
        }
      }
      out(plan, Boolean(values.json), () => formatPlan(plan, written));
      return;
    }
    case "checks": {
      // The subcommand is the first plain word, so `va checks --json rm t` removes t.
      const before = splitDashDash(rest).before;
      let at = -1;
      for (let i = 0; i < before.length && at === -1; i++) {
        if (VALUE_FLAGS.has(before[i]!)) i += 1;
        else if (!before[i]!.startsWith("-")) at = i;
      }
      const sub = at === -1 ? "list" : rest[at]!;
      const subArgs = at === -1 ? rest : [...rest.slice(0, at), ...rest.slice(at + 1)];
      if (sub === "list") {
        const { values } = parse(subArgs, {});
        const repo = repoFrom(values);
        const reg = loadRegistry(repo);
        const drift = verificationDrift(repo);
        out(reg, Boolean(values.json), () => formatChecks(reg, drift));
        return;
      }
      if (sub === "add") {
        const { before, after } = splitDashDash(subArgs);
        const { values, positionals } = parse(
          before,
          {
            lane: { type: "string" },
            covers: { type: "string", multiple: true },
            proves: { type: "string" },
            bounds: { type: "string" },
            description: { type: "string" },
            skill: { type: "string" },
            timeout: { type: "string" },
            expect: { type: "string" },
            reproduces: { type: "string" },
            sync: { type: "boolean" },
          },
          {
            positionals: 1,
            // An unquoted --covers src/* reaches va as several files; only the first is the flag's value.
            hint: (_, afterOption) =>
              afterOption === "covers"
                ? "Quote a glob so the shell does not expand it, as in --covers 'src/*'. Put the check's command after --."
                : "Put the command after --, as in va checks add <id> --lane <lane> -- npm test.",
          },
        );
        const id = positionals[0];
        if (!id) die("Usage: va checks add <id> --lane <lane> -- <command>");
        if (!after.length) die("Put the command after --, for example: va checks add unit --lane unit -- npm test");
        const lane = values.lane as Lane | undefined;
        if (!lane || !LANES.includes(lane)) die(`--lane must be one of: ${LANES.join(", ")}`);
        // Without --covers, an update keeps the check's covered files; only a new check starts with none.
        const covers = values.covers?.flatMap(splitGlobList);
        const command = shellJoin(after);
        if (!values.json && /^\s*(?:va|npx\s+(?:-y\s+)?verifyanything)\b/.test(command)) {
          process.stderr.write(`Warning: check "${id}" invokes va (${command}). Registered checks and ./verify.sh should call repo-owned commands so CI and fresh clones without va do not fail.\n`);
        }
        if (!values.json && process.platform === "win32" && hasWindowsOnlyQuoting(after, command)) {
          process.stderr.write(`Warning: check "${id}" was saved with Windows cmd.exe quoting (${command}), which may not run identically under POSIX sh. For cross-platform checks, pass one portable command string or call a script file.\n`);
        }
        const res = upsertCheck(repoFrom(values), {
          id,
          lane,
          command,
          covers,
          proves: values.proves,
          bounds: values.bounds,
          description: values.description,
          skill: values.skill,
          timeoutSeconds: timeoutFlag(values.timeout),
          expect: values.expect,
          reproduces: values.reproduces,
          syncCommit: values.sync ? "HEAD" : undefined,
        });
        const next = res.check.reproduces
          ? `prove it reproduces the bug with ${bold(`va can-fail --check ${res.check.id} --edit <file> --find <text> --replace <text>`)}, where the edit is a candidate fix`
          : `prove it can fail with ${bold(`va can-fail --check ${res.check.id} --edit <file> --find <text> --replace <text>`)}`;
        const warnings = res.warning ? res.warning.split("\n").map((w) => `\n${yellow("warning")} ${w}`).join("") : "";
        out(res, Boolean(values.json), () => `${res.created ? "Added" : "Updated"} ${bold(res.check.id)}. Next: ${next}${warnings}`);
        return;
      }
      if (sub === "rm" || sub === "remove") {
        const { values, positionals } = parse(subArgs, {}, { positionals: 1 });
        if (!positionals[0]) die("Usage: va checks rm <id>");
        const removed = removeCheck(repoFrom(values), positionals[0]);
        if (removed || values.json) out({ removed }, Boolean(values.json), () => `Removed ${positionals[0]}.`);
        // Exits 1 like `va checks sync` does for a missing check, so a script sees nothing was removed.
        else if (!process.stderr.destroyed) process.stderr.write(`${errorLabel()} No check "${positionals[0]}". List checks with va checks.\n`);
        if (!removed) process.exitCode = 1;
        return;
      }
      if (sub === "sync") {
        const { values, positionals } = parse(subArgs, { ref: { type: "string" } }, { positionals: 1 });
        if (!positionals[0]) die("Usage: va checks sync <id> [--ref HEAD]");
        const c = syncCheck(repoFrom(values), positionals[0], values.ref ?? "HEAD");
        out(c, Boolean(values.json), () => `${c.id} now syncs at ${c.syncCommit?.slice(0, 10)}.`);
        return;
      }
      die(`Unknown checks subcommand "${sub}". Use add, rm, sync, or leave it out to list the checks.`);
    }
    case "run": {
      const { before, after } = splitDashDash(rest);
      const { values } = parse(before, { check: { type: "string" }, name: { type: "string" }, repeat: { type: "string" }, timeout: { type: "string" } }, { hint: afterDashDash("va run -- npm test") });
      if (!values.check && !after.length) die("Usage: va run --check <id>  or  va run -- <command>");
      if (values.check && after.length) die("Pass --check or a command after --, not both. To label a command's run, use --name.");
      const repo = repoFrom(values);
      const e = await runAndRecord(repo, {
        checkId: values.check,
        command: after.length ? shellJoin(after) : undefined,
        name: values.name,
        repeat: wholeNumber("--repeat", values.repeat, MAX_REPEAT, "", 5),
        timeoutSeconds: timeoutFlag(values.timeout),
      });
      out(e, Boolean(values.json), () => formatCheckEntry(e, currentRunId(repo)));
      if (failsGate(e)) process.exitCode = 1;
      return;
    }
    case "affected": {
      const { values } = parse(rest, { base: { type: "string" }, run: { type: "boolean" }, strict: { type: "boolean" } });
      const repo = repoFrom(values);
      const res = await performAffected(repo, {
        base: values.base, run: Boolean(values.run), strict: values.strict,
        onSelection: (selection) => { if (!values.json) write(formatAffected(selection, values.strict) + "\n"); },
        onResult: (entry) => { if (!values.json) write(formatCheckEntry(entry, currentRunId(repo)) + "\n"); },
      });
      if (values.json) out(res, true, () => "");
      else for (const issue of res.issues ?? []) write(errorLabel() + " " + show(issue.message) + "\n");
      if (res.error || res.results?.some(failsGate)) process.exitCode = 1;
      return;
    }
    case "can-fail": {
      const { before, after } = splitDashDash(rest);
      const { values } = parse(
        before,
        {
          check: { type: "string" },
          name: { type: "string" },
          edit: { type: "string" },
          find: { type: "string" },
          replace: { type: "string" },
          all: { type: "boolean" },
          patch: { type: "string" },
          against: { type: "string" },
          keep: { type: "string", multiple: true },
          describe: { type: "string" },
          timeout: { type: "string" },
          expect: { type: "string" },
          times: { type: "string" },
        },
        { hint: afterDashDash("va can-fail -- npm test") },
      );
      if (values.check && after.length) die("Pass --check or a command after --, not both. To label a command's run, use --name.");
      if (values.keep && !values.against) die("--keep works only with --against: it names the files --against leaves as they are.");
      if (values.all && !values.edit) die("--all works only with --edit: it replaces every match of --find.");
      let edits: Edit[] | undefined;
      if (values.edit) {
        if (values.find === undefined || values.replace === undefined) die("--edit needs --find and --replace");
        // From the current folder, as --patch and va attach read their files.
        edits = [{ file: resolve(values.edit), find: values.find, replace: values.replace, all: values.all }];
      }
      const res = await checkCanFail(repoFrom(values), {
        checkId: values.check,
        command: after.length ? shellJoin(after) : undefined,
        name: values.name,
        description: values.describe,
        edits,
        // Bytes, so a patch to a file that is not UTF-8 reaches git apply unchanged.
        patch: values.patch ? readFileSync(resolve(values.patch)) : undefined,
        againstRef: values.against,
        keep: values.keep,
        timeoutSeconds: timeoutFlag(values.timeout),
        expect: values.expect,
        times: wholeNumber("--times", values.times, 50, "", 3),
      }, {
        onWait: (message) => void (!process.stderr.destroyed && process.stderr.write(`${onStderr.dim(message)}\n`)),
        onStop: (message) => void (!process.stderr.destroyed && process.stderr.write(`${message}\n`)),
      });
      out({ ...res.entry, explanation: res.explanation }, Boolean(values.json), () => formatCanFail(res));
      // A file that was not put back may still hold the break: never a success, whatever the verdict.
      if ((res.entry.verdict !== "can-fail" && res.entry.verdict !== "reproduces") || !res.entry.restored) process.exitCode = 1;
      return;
    }
    case "same": {
      const { before, after } = splitDashDash(rest);
      const { values } = parse(
        before,
        {
          times: { type: "string" },
          against: { type: "string" },
          match: { type: "string" },
          ignore: { type: "string", multiple: true },
          file: { type: "string", multiple: true },
          also: { type: "string", multiple: true },
          stderr: { type: "boolean" },
          name: { type: "string" },
          timeout: { type: "string" },
          "expect-exit": { type: "string" },
        },
        { hint: afterDashDash("va same -- npm test") },
      );
      const expectExit = values["expect-exit"] === undefined ? undefined : Number(values["expect-exit"]);
      if (expectExit !== undefined && !(values["expect-exit"]!.trim() && Number.isInteger(expectExit))) die("--expect-exit must be a whole number, such as 1");
      // The help shows `va same -- <command> --also "<other>"`, so --also pairs at the end of the command belong to va.
      let command = after;
      const trailingAlso: string[] = [];
      for (;;) {
        const last = command.at(-1);
        if (last?.startsWith("--also=")) {
          trailingAlso.unshift(last.slice("--also=".length));
          command = command.slice(0, -1);
        } else if (command.length >= 3 && command.at(-2) === "--also") {
          trailingAlso.unshift(last!);
          command = command.slice(0, -2);
        } else break;
      }
      const commands = [...(command.length ? [shellJoin(command)] : []), ...(values.also ?? []), ...trailingAlso];
      if (!commands.length) die("Usage: va same [--times 3] [--against ref] -- <command> [--also \"<other command>\"]");
      const repo = repoFrom(values);
      const e = await checkDeterminism(repo, {
        commands,
        times: wholeNumber("--times", values.times, MAX_TIMES, "", 3),
        againstRef: values.against,
        match: values.match,
        ignore: values.ignore,
        // From the current folder, as --edit, --patch, and va attach read their files. A file in the repo
        // is named from the repo root, where the command runs.
        files: values.file?.map((f) => {
          const abs = resolve(f);
          const rel = relative(repo, abs);
          return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : abs;
        }),
        includeStderr: values.stderr,
        name: values.name,
        timeoutSeconds: timeoutFlag(values.timeout),
        expectExit,
      });
      const next = e.unexpectedExit === undefined ? "" : `\nIf exit code ${e.unexpectedExit} is expected, rerun with --expect-exit ${e.unexpectedExit}.`;
      out(e, Boolean(values.json), () => formatDeterminism(e) + next);
      if (e.verdict !== "deterministic") process.exitCode = 1;
      return;
    }
    case "formal": {
      const { values, positionals } = parse(
        rest,
        {
          runner: { type: "string" },
          workers: { type: "string" },
          timeout: { type: "string" },
          "no-download": { type: "boolean" },
        },
        { positionals: Infinity },
      );
      const repo = repoFrom(values);
      const targets = positionals.map((p) => (isAbsolute(p) ? p : values.repo ? resolve(repo, p) : resolve(p)));
      const asJson = Boolean(values.json);
      const r = await runFormal(repo, {
        targets: targets.length ? targets : undefined,
        runner: values.runner as "auto" | "java" | "docker" | undefined,
        workers: values.workers,
        timeoutSeconds: timeoutFlag(values.timeout),
        download: !values["no-download"],
        onLog: asJson ? undefined : (msg) => void (!process.stderr.destroyed && process.stderr.write(`${onStderr.dim(msg)}\n`)),
        onResult: asJson ? undefined : (item) => write(formatFormalItem(item) + "\n"),
      });
      if (asJson) out(r, true, () => "");
      else write(formatFormalSummary(r) + "\n");
      if (!r.passed) process.exitCode = 1;
      return;
    }
    case "attach": {
      const { values, positionals } = parse(rest, { label: { type: "string" }, feature: { type: "string" }, proves: { type: "string" } }, { positionals: 1 });
      if (!positionals[0] || !values.label) die("Usage: va attach <file> --label <text> [--feature id] [--proves text]");
      const e = recordArtifact(repoFrom(values), { path: resolve(positionals[0]), label: values.label, feature: values.feature, proves: values.proves });
      out(e, Boolean(values.json), () => `Kept ${bold(show(e.label))} from ${show(e.source)} as ${show(e.path)}.${e.masked ? ` Replaced ${e.maskedValues ?? "its"} credential${e.maskedValues === 1 ? "" : "s"} with *** in the copy.` : ""}`);
      return;
    }
    case "note": {
      const { values, positionals } = parse(rest, { kind: { type: "string" } }, { positionals: Infinity });
      const kind = (values.kind ?? "not-verified") as "not-verified" | "finding" | "note";
      if (!["not-verified", "finding", "note"].includes(kind)) die("--kind must be not-verified, finding, or note");
      if (!positionals.join(" ").trim()) die("Usage: va note <text> [--kind not-verified|finding|note]. The text must not be empty.");
      const e = recordNote(repoFrom(values), kind, positionals.join(" "));
      // A note is a gap unless it says otherwise, so a skipped check is never left out of the report.
      const section = { "not-verified": "Not verified", finding: "Findings", note: "Notes" }[kind];
      out(e, Boolean(values.json), () => `Noted under "${section}" in the report.${values.kind ? "" : " For a plain note, pass --kind note."}`);
      return;
    }
    case "report": {
      const { values } = parse(rest, {
        "not-verified": { type: "string", multiple: true },
        finding: { type: "string", multiple: true },
        base: { type: "string" },
        close: { type: "boolean" },
        run: { type: "string" },
      });
      if ([...(values["not-verified"] ?? []), ...(values.finding ?? [])].some((t) => !t.trim())) die("--not-verified and --finding need text. Write what was not verified, or the finding.");
      const r = buildReport(repoFrom(values), { runId: values.run, base: values.base, notVerified: values["not-verified"], findings: values.finding, close: values.close });
      const closed = closeLine(r, values.close);
      out({ path: r.path, markdown: r.markdown, entries: r.entries, ...(r.next ? { next: r.next } : {}) }, Boolean(values.json), () => `${showLines(r.markdown)}\n${dim(`Written to ${show(r.path)}`)}${closed ? `\n${show(closed)}` : ""}`);
      return;
    }
    case "publish": {
      const { values } = parse(rest, { remote: { type: "string" }, base: { type: "string" }, run: { type: "string" }, yes: { type: "boolean", short: "y" }, plan: { type: "string" } });
      const repo = repoFrom(values);
      // An empty --run, --remote, or --base means the default, as va report reads --run "".
      const runId = values.run?.trim() ? values.run : undefined;
      const remote = values.remote?.trim() ? values.remote : undefined;
      const base = values.base?.trim() ? values.base : undefined;
      if (!values.yes) {
        const plan = planPublish(repo, { runId, remote, base });
        // The person approves what this prints, so a file name must not be able to move the cursor or hide lines.
        const p = showAll(plan);
        const size = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
        out({ status: "needs_confirmation", plan }, Boolean(values.json), () =>
          [
            `Would push ${p.files.length} files to ${p.remote} (${p.remoteUrl}) as branch ${bold(p.branch)}${p.previous ? `, on top of the earlier push (${p.previous.slice(0, 10)})` : ""}:`,
            `  REPORT.md${p.base ? ` (diff compared against ${p.base})` : ""}`,
            ...p.artifacts.map((a) => {
              const masking = a.masking === "masked" ? `${a.maskedValues ?? "some"} credential${a.maskedValues === 1 ? "" : "s"} masked` : a.masking === "read" ? yellow("nothing masked") : yellow("not read, an image or video");
              return `  ${a.file}  from ${a.source}, ${size(a.bytes)}, ${masking}${a.outsideRepo ? yellow(", outside the repo") : ""}`;
            }),
            ...(p.unmasked.length
              ? [yellow(`Look at each of these before you agree: ${p.unmasked.map((u) => u.file).join(", ")}. va cannot read text in images or video, and its masking covers common credential formats, not every one.`)]
              : []),
            ...(p.refused ?? []).map((r) => yellow(`Left out: ${r.label} (${r.file}). ${r.why}`)),
            ...(p.missing ? [yellow(`Left out because the file is gone: ${p.missing.join(", ")}.`)] : []),
            ...(p.warning ? [yellow(p.warning)] : []),
            dim(p.note),
            "",
            `Rerun with ${bold(`--yes --plan ${p.fingerprint}`)} to push exactly this.`,
          ].join("\n"),
        );
        // Nothing was pushed yet; exits 1 as setup does when it needs confirmation.
        process.exitCode = 1;
        return;
      }
      // The person approves a plan, and the push is bound to it, as publish_evidence requires.
      if (!values.plan) die("Pushing needs the plan's fingerprint. Run va publish, show the person the plan, then run va publish --yes --plan <fingerprint>.");
      const r = await publishEvidence(repo, { runId, remote, base, fingerprint: values.plan });
      const pushed =
        r.status === "unchanged"
          ? `Nothing new since the earlier push. ${r.branch} is still at ${r.commit.slice(0, 10)}.`
          : `${green("Pushed")} ${r.branch} (${r.commit.slice(0, 10)})${r.previous ? `, on top of the earlier push (${r.previous.slice(0, 10)})` : ""}.`;
      out(r, Boolean(values.json), () => `${pushed}\n\n${showLines(r.markdown)}\n${dim(`Written to ${show(r.reportPath)}`)}`);
      return;
    }
    case "drift": {
      const { values } = parse(rest, { strict: { type: "boolean" } });
      const d = verificationDrift(repoFrom(values));
      out(d, Boolean(values.json), () => formatDrift(d));
      if (values.strict && !allCurrent(d)) process.exitCode = 1;
      return;
    }
    case "new-run": {
      const { values } = parse(rest, {});
      const run = startRun(repoFrom(values));
      out(run, Boolean(values.json), () => `Started run ${run.runId}.`);
      return;
    }
    case "restore": {
      const { values } = parse(rest, { original: { type: "boolean" }, keep: { type: "boolean" }, "force-stale": { type: "string" } });
      if (values.original && values.keep) die("Pass --original or --keep, not both.");
      const r = recoverInterruptedBreak(repoFrom(values), { resolve: values.original ? "original" : values.keep ? "keep" : undefined, forceStale: values["force-stale"] });
      out(r, Boolean(values.json), () => formatRecovery(r));
      if (r.retry || r.unresolved.length) process.exitCode = 1;
      return;
    }
    default:
      die(`Unknown command "${cmd}". Run va --help.`);
  }
}

// The MCP server speaks on stdout and handles a closed pipe itself.
if (process.argv[2] !== "mcp") for (const stream of [process.stdout, process.stderr]) quietOnClosedPipe(stream);

main(process.argv.slice(2)).catch((e: unknown) => {
  if (!(e instanceof Stop)) reportError((e as Error).message ?? String(e), 1);
});
