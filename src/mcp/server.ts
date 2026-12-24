import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { surveyRepo } from "../core/survey.js";
import { planVerification, writePlan, type VerificationPlan } from "../core/plan.js";
import { performAffected } from "../core/affected.js";
import { loadRegistry, MAX_REPEAT, MAX_TIMEOUT_SECONDS, runAndRecord, syncCheck, upsertCheck, verificationDrift, removeCheck } from "../core/checks.js";
import { checkCanFail, recoverInterruptedBreak } from "../core/canFail.js";
import { checkDeterminism, MAX_TIMES } from "../core/determinism.js";
import { gatePassed, recordArtifact, recordNote, showsBug, startRun, type OutputSummary } from "../core/evidence.js";
import { buildReport, closeLine } from "../core/report.js";
import { planPublish, publishEvidence } from "../core/publish.js";
import { runDoctor } from "../core/doctor.js";
import { GitReadError, gitTopLevel, repoRoot } from "../core/git.js";
import { withCancel } from "../core/exec.js";
import { packageRoot, packageVersion } from "../setup/clients.js";
import { LANES, type Lane, type Survey } from "../core/types.js";

/**
 * A path as the platform's shell reads it back. A path of plain characters stays bare. Otherwise it is
 * quoted: in single quotes on Linux and macOS, so a space, $, a backtick, or an apostrophe stays text, and
 * in double quotes on Windows, where a path cannot hold a double quote.
 */
export function shellPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w/.:@%+=,-]+$/.test(p)) return p;
  return platform === "win32" ? `"${p}"` : `'${p.replaceAll("'", `'\\''`)}'`;
}

/**
 * This server's own CLI: the Node running it and its script, by full path. An agent that needs the CLI
 * (a result cut to fit, a plan too long to show) runs it this way. npx run inside a repo reads that
 * repo's .npmrc, which can name the registry, and so the code, that runs.
 */
const CLI = `${shellPath(process.execPath)} ${shellPath(join(packageRoot(), "dist", "cli.js"))}`;
const CLI_LINE = `The va CLI does the same as these tools, and with --json it returns results whole. If va is not installed, run it as ${CLI} --repo <repo> <command>, never through npx inside a repo: npx reads the repo's .npmrc, which can choose the code that runs.`;

/** What makes a run slow and costly, for agents that start from the MCP server rather than the skill. */
const COST_LINE =
  "Keep tool calls few: each call sends the whole conversation again. Run several registrations, proofs, or attachments in one shell command with the CLI, wait for it in the foreground rather than polling a log, and read the CLI's short output of va survey, va plan --write, and va doctor rather than the full JSON these tools return.";

const INSTRUCTIONS = `Verify Anything sets up and runs the checks that prove a change works in any repository, and collects the proof for the PR.

Typical flows:
- Set up verification: a green gate first. survey_repo, run the existing tests, write ./verify.sh that runs every check, add one real drive of the app's entry point, register_check each, and prove each with check_can_fail. Then plan_verification, write .verify/PROMISES.md starting with the top 3 to 5 user-facing promises, and deepen lane by lane as time allows.
- Verify a change: new_evidence_run, run_affected_checks (use run_check with repeat to measure flakes), drive the changed feature with the repo's verify skill and record_artifact the proof, check_can_fail for new tests (or check_determinism with againstRef for refactors), evidence_report with base and close: true for the PR body (lists changed files, check proofs and gaps in test execution), then publish_evidence only after the person approves its plan.
- Maintain: verification_drift lists checks whose covered code changed since they were last confirmed.
- Formal TLA+ specs: run \`va formal [dir-or-cfg...]\` interactively via the CLI (uses Java 11+ or Docker fallback, checks \`\\* expect: violation <Name>\` or \`violation temporal\` seeded-bug configs); call a repo-owned TLC command in verify.sh and pass \`bounds\` to \`register_check\`.

Rules: a check counts only after it has been seen failing; say what was not verified; coverage is a hint, never a gate. The verify-anything skill holds the full method.

${CLI_LINE} ${COST_LINE}`;

const PASS_REPO = "Pass the repository's absolute path as repo.";

/**
 * Some clients send "" for an argument the model left out. For an optional string it means the same as
 * leaving it out. register_check's expect and reproduces are the exception: there "" clears the value.
 */
function given(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

/**
 * An optional choice from `values`. As for an optional string, "" or blank text means left out. It is
 * read before validation, which would otherwise refuse "" before the tool runs.
 */
function optionalChoice<const T extends readonly [string, ...string[]]>(values: T) {
  return z.preprocess((v) => (typeof v === "string" && !v.trim() ? undefined : v), z.enum(values).optional());
}

/**
 * The repo a tool acts on. A path that is not a folder is an error, never an empty repo. Without a repo
 * argument the server's own folder is used only when it is inside a git repository: agents often start
 * the server in a home folder, and a tool would then write .verify/ there.
 */
function repoOf(repoArg?: string, opts: { anyFolder?: boolean } = {}): string {
  const repo = given(repoArg);
  // A relative path would resolve against the server's folder, which is where an omitted repo is refused.
  // Only this platform's absolute paths count: on Linux and macOS, C:/x and \\server\share are relative.
  if (repo !== undefined && !isAbsolute(repo)) throw new Error(`repo must be an absolute path, not "${repo}". ${PASS_REPO}`);
  try {
    if (repo !== undefined || opts.anyFolder) return repoRoot(repo ?? process.cwd());
  } catch (e) {
    if (e instanceof GitReadError) throw e;
    throw new Error(`${(e as Error).message} ${PASS_REPO}`);
  }
  const cwd = process.cwd();
  const top = gitTopLevel(cwd);
  if (!top) throw new Error(`The server runs in ${cwd}, which is not in a git repository. ${PASS_REPO}`);
  return top;
}

/** The most characters one tool result holds. Clients cut or drop longer results, so the agent may never see the answer. */
export const RESULT_LIMIT = 40_000;

/** A copy of value with each list cut to its first `items` entries and each string to `chars` characters. */
function shrink(value: unknown, items: number, chars: number): unknown {
  if (typeof value === "string") return value.length > chars ? `${value.slice(0, chars)} ... (${value.length - chars} more characters)` : value;
  if (Array.isArray(value)) {
    const kept = value.slice(0, items).map((v) => shrink(v, items, chars));
    return value.length > items ? [...kept, `... and ${value.length - items} more`] : kept;
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v, items, chars)]));
  return value;
}

/**
 * The value as a tool returns it: unchanged when it fits in RESULT_LIMIT, or else with lists and long
 * text cut, as little as fits, and a `cut` field that says so. The CLI with --json gives everything.
 */
export function capResult(value: unknown): unknown {
  const fits = (v: unknown): boolean => JSON.stringify(v, null, 1).length <= RESULT_LIMIT;
  if (fits(value)) return value;
  for (const [items, chars] of [[100, 4000], [50, 2000], [20, 1000], [10, 500], [5, 200], [2, 100], [1, 50]] as const) {
    const note = `This result was cut to fit: lists show their first ${items} items and text its first ${chars} characters. Run the same command with the va CLI and --json for all of it.`;
    const small = shrink(value, items, chars);
    const out = small && typeof small === "object" && !Array.isArray(small) ? { ...small, cut: note } : { cut: note, value: small };
    if (fits(out)) return out;
  }
  return { cut: "This result was too large to return. Run the same command with the va CLI and --json." };
}

function json(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(capResult(value), null, 1) }] };
}

/** Text a tool returns, cut to RESULT_LIMIT with a note that names `file`, which holds all of it. */
export function capText(value: string, file: string): string {
  if (value.length <= RESULT_LIMIT) return value;
  const note = `\n\n[This result was cut here. The full text is in ${file}.]`;
  return value.slice(0, RESULT_LIMIT - note.length) + note;
}

function text(value: string, file: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: capText(value, file) }] };
}

/** How a run ended, when it did not simply exit: a timeout, a signal, or a command that never started. */
function ending(r: OutputSummary): { timedOut?: true; signal?: string; spawnError?: string } {
  return { ...(r.timedOut ? { timedOut: true } : {}), ...(r.signal ? { signal: r.signal } : {}), ...(r.spawnError ? { spawnError: r.spawnError } : {}) };
}

/**
 * An error cut to RESULT_LIMIT. An error names its next step last, as "Run va restore, then rerun." ends
 * a list of every file a killed can-fail run left broken, so the cut is in the middle: the start says
 * what went wrong and the end says what to do.
 */
export function capError(message: string): string {
  if (message.length <= RESULT_LIMIT) return message;
  const tail = 2_000;
  const note = (n: number): string => ` [... ${n} characters cut here. The va CLI prints the whole error.] `;
  const head = RESULT_LIMIT - tail - note(message.length).length;
  return message.slice(0, head) + note(message.length - head - tail) + message.slice(-tail);
}

function fail(e: unknown): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: capError((e as Error).message ?? String(e)) }], isError: true };
}

// Tool calls that run commands stop them when the call is cancelled (notifications/cancelled, sent when
// the person presses Esc) or when the client goes away. A stopped command records nothing, and can-fail
// puts the files back before its call ends.
const leaving = new AbortController();
let inFlight = 0;
let onIdle: (() => void) | undefined;

async function cancellable<T>(extra: { signal: AbortSignal }, fn: () => Promise<T>): Promise<T> {
  inFlight++;
  try {
    return await withCancel(AbortSignal.any([extra.signal, leaving.signal]), fn);
  } finally {
    inFlight--;
    if (inFlight === 0) onIdle?.();
  }
}

/** Resolves once no cancellable call is running, or after `ms` regardless. */
function whenIdle(ms: number): Promise<void> {
  if (inFlight === 0) return Promise.resolve();
  return new Promise((done) => {
    onIdle = done;
    setTimeout(done, ms).unref();
  });
}

export function compactSurvey(s: Survey): unknown {
  return {
    root: s.root,
    name: s.name,
    git: s.git,
    files: s.files,
    languages: s.languages,
    packageManager: s.packageManager,
    surfaces: s.surfaces,
    frameworks: s.frameworks.map((f) => `${f.claim} (${f.evidence[0]?.path ?? "?"})`),
    commands: s.commands.slice(0, 25).map((c) => ({ name: c.name, command: c.command, purpose: c.purpose })),
    testing: { files: s.testing.testFiles, frameworks: s.testing.frameworks.map((f) => f.claim), samples: s.testing.sampleTestFiles.slice(0, 5) },
    verification: s.verification.map((f) => `${f.kind === "inferred" ? "(inferred) " : ""}${f.claim}: ${f.evidence.map((e) => e.path).join(", ")}`),
    agentRules: s.agentRules,
    ci: s.ci.map((c) => ({ path: c.path, runs: c.runs.slice(0, 8) })),
    hotspots: {
      formal: s.hotspots.formal.slice(0, 5).map((h) => ({ path: h.path, score: h.score, signals: h.signals.slice(0, 3).map((x) => `${x.signal} @${x.line}: ${x.text}`) })),
      nondeterminism: s.hotspots.nondeterminism.slice(0, 5).map((h) => ({ path: h.path, signals: h.signals.slice(0, 3).map((x) => `${x.signal} @${x.line}`) })),
      pure: s.hotspots.pure.slice(0, 5).map((h) => ({ path: h.path, functions: h.signals.slice(0, 4).map((x) => x.signal.replace(/^function /, "")) })),
    },
    unknowns: s.unknowns,
  };
}

/**
 * The plan in short, as va plan prints it: each lane's verdict, why, and first tool, the draft rules
 * section, and where the rest is. The whole plan is about 16,000 characters of JSON, which every later
 * call would send again.
 */
export function compactPlan(plan: VerificationPlan, written?: string): unknown {
  return {
    name: plan.name,
    summary: plan.summary,
    lanes: plan.lanes.map((l) => ({
      lane: l.lane,
      verdict: l.verdict,
      title: l.title,
      ...(l.verdict === "skip" ? {} : { why: l.why }),
      ...(l.verdict !== "skip" && l.tools[0] ? { tool: l.tools[0].setup ? `${l.tools[0].name} (${l.tools[0].setup})` : l.tools[0].name } : {}),
    })),
    rulesSection: plan.rulesSection,
    unknowns: plan.unknowns,
    next: written
      ? `Each lane's steps, evidence, tools, and done-when bar are in ${written}. Read a lane there when you start it.`
      : 'Call again with write: true to save each lane\'s steps, evidence, tools, and done-when bar to .verify/PLAN.md, or with detail: "full" to get them here.',
  };
}

const repoArg = z.string().optional().describe("Absolute path to the repository. Without it, the server's working folder is used when that folder is inside a git repository.");

/** The bundled on-screen check, for a prompt to name to an agent that may not have the skill installed. */
const ONSCREEN_HELPER = join(packageRoot(), "skill", "verify-anything", "scripts", "onscreen.mjs");

/** The bundled skill, for a prompt to point at a recipe an agent without the skill installed can still read. */
const SKILL_FILE = join(packageRoot(), "skill", "verify-anything", "SKILL.md");
const E2E_FILE = join(packageRoot(), "skill", "verify-anything", "references", "e2e.md");

export function createServer(): McpServer {
  const server = new McpServer({ name: "verifyanything", version: packageVersion() }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "survey_repo",
    {
      title: "Survey a repository",
      description:
        "Read a repository and report what a user touches (web UI, game, API, CLI, desktop, mobile, library), how it runs, what tests and verification already exist, agent rule files, CI commands, and hotspots: files with concurrency/retry/state/money logic (formal candidates), randomness or clock reads (determinism candidates), and pure logic (property-test candidates). Every claim carries the file that backs it; inferred claims are marked.",
      inputSchema: { repo: repoArg, detail: optionalChoice(["summary", "full"]).describe("full returns every signal and command") },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, detail }) => {
      try {
        const s = surveyRepo(repoOf(repo));
        return json(detail === "full" ? s : compactSurvey(s));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plan_verification",
    {
      title: "Plan verification lanes",
      description:
        "Turn a survey into a verification plan: for each lane (rules, e2e, unit, determinism, property, reference, formal, scenario, release) a verdict (present, recommended, optional, skip), why, and the first tool, plus a draft AGENTS.md Verification section. With write: true, saves the full plan, with each lane's files, tool choices, steps, and done-when bar, to .verify/PLAN.md and .verify/plan.json in the repo. detail: full returns the full plan here, about 16,000 characters.",
      inputSchema: { repo: repoArg, write: z.boolean().optional(), detail: optionalChoice(["summary", "full"]).describe("full returns every lane's evidence, tools, steps, and done-when bar") },
    },
    async ({ repo, write, detail }) => {
      try {
        const root = repoOf(repo);
        const plan = planVerification(surveyRepo(root));
        const written = write ? writePlan(root, plan) : undefined;
        return json(detail === "full" ? plan : compactPlan(plan, written));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_checks",
    {
      title: "List registered checks",
      description: "List the checks in .verify/checks.json with their lane, command, covered files, whether each has been seen failing, and its sync commit.",
      inputSchema: { repo: repoArg },
      annotations: { readOnlyHint: true },
    },
    async ({ repo }) => {
      try {
        return json(loadRegistry(repoOf(repo)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "register_check",
    {
      title: "Register or update a check",
      description:
        "Add or update a check in .verify/checks.json so every later agent can run it. covers lists globs for the code the check is about (used by run_affected_checks and verification_drift). Set syncCommit to HEAD once you have confirmed the check describes the current code. Changing the command clears its fail-first record. Refuses while a check_can_fail break is on disk.",
      inputSchema: {
        repo: repoArg,
        id: z.string().describe("lowercase id, e.g. unit, replay-determinism, lease-tla"),
        lane: z.enum(LANES as [Lane, ...Lane[]]),
        command: z.string().describe("shell command run from the repo root; exit 0 means pass"),
        description: z.string().optional(),
        covers: z.array(z.string()).optional().describe("globs such as src/sim/** ; empty means the check always runs"),
        proves: z.string().optional().describe("one sentence: what a pass shows"),
        bounds: z.string().optional().describe("for a formal check: the bounds it checks, e.g. '2 workers, 3 retries'; shown next to the result in evidence_report. Empty string clears it."),
        skill: z.string().optional().describe("path to a project-local skill that explains the check"),
        timeoutSeconds: z.number().int().positive().max(MAX_TIMEOUT_SECONDS).optional(),
        expect: z.string().optional().describe("regular expression for the failure this check exists to report, e.g. 'AssertionError|expected .* to'; check_can_fail then requires it in the broken output. Empty string clears it."),
        reproduces: z.string().optional().describe("for a check that fails until a bug is fixed: the finding, in one sentence. run_check reports its failure as the bug reproducing, unless it timed out, could not start, missed expect, or crashed while loading with no expect: then notReproduced says why, and it counts as a failure. check_can_fail takes a candidate fix as the break. Empty string clears it once the bug is fixed."),
        syncCommit: z.string().optional().describe("HEAD or a commit where the check was confirmed to describe the covered code"),
      },
    },
    async (args) => {
      try {
        const { repo, description, proves, skill, syncCommit, ...input } = args;
        // Empty here means left out, so an update keeps the stored value. expect, reproduces, and bounds keep "", which clears them.
        return json(upsertCheck(repoOf(repo), { ...input, description: given(description), proves: given(proves), skill: given(skill), syncCommit: given(syncCommit) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "remove_check",
    {
      title: "Remove a check",
      description: "Remove a check from .verify/checks.json.",
      inputSchema: { repo: repoArg, id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ repo, id }) => {
      try {
        return json({ removed: removeCheck(repoOf(repo), id) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "sync_check",
    {
      title: "Mark a check as matching the code",
      description: "Set a check's sync commit after you confirmed (by reading the covered code and rerunning) that the check still describes it. Do not sync a check you have not rerun.",
      inputSchema: { repo: repoArg, id: z.string(), ref: z.string().optional().describe("defaults to HEAD") },
    },
    async ({ repo, id, ref }) => {
      try {
        return json(syncCheck(repoOf(repo), id, given(ref)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "run_check",
    {
      title: "Run a check and keep the evidence",
      description:
        "Run a registered check (checkId) or any shell command from the repo root. Pass repeat (1–100) to run the check multiple times, measure its pass rate, and fail the gate if any run fails or flakes (for a repro check, passes the gate only when every run reproduces the bug). Saves stdout, stderr, exit code, and timing into the current evidence run under .verify/runs/ and returns the result with the output tail. Refuses while a check_can_fail run is active or may have left a break on disk; wait for it, or call restore_interrupted_break if it was killed. A check_can_fail call that starts while this runs waits for it.",
      inputSchema: {
        repo: repoArg,
        checkId: z.string().optional(),
        command: z.string().optional(),
        name: z.string().optional().describe("label for the report"),
        repeat: z.number().int().min(1).max(MAX_REPEAT).optional().describe("run the check this many times to measure pass rate and detect flakiness (default 1)"),
        timeoutSeconds: z.number().int().positive().max(MAX_TIMEOUT_SECONDS).optional(),
      },
    },
    async ({ repo, checkId, command, name, repeat, timeoutSeconds }, extra) => {
      try {
        const entry = await cancellable(extra, () => runAndRecord(repoOf(repo), { checkId: given(checkId), command: given(command), name: given(name), repeat, timeoutSeconds }));
        const ok = gatePassed(entry);
        if (entry.flaky) {
          const detail = entry.reproduces
            ? `reproduced ${entry.reproduced ?? 0} of ${entry.repeat} runs (passed ${entry.passes ?? 0} of ${entry.repeat})`
            : `passed ${entry.passes ?? 0} of ${entry.repeat} runs`;
          return json({
            ...entry,
            gatePassed: ok,
            next: `This check is flaky (${detail}), so it fails the gate. Fix the flake (async wait, shared state, or test order) rather than retrying or skipping.`,
          });
        }
        // A repro check that passes fails the gate until it is converted, as va run and the skill's repro wrapper say.
        return json(entry.reproduces && entry.result.passed ? { ...entry, gatePassed: ok, next: "The bug looks fixed, so this check now fails the gate. Clear reproduces with register_check (reproduces: \"\"), then prove it again with check_can_fail." } : { ...entry, gatePassed: ok });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "run_affected_checks",
    {
      title: "Run the checks a change touches",
      description:
        "Find files changed since a base (default origin/HEAD, origin/main, origin/master, main, or master) plus uncommitted changes, select registered checks whose covers match them (checks with no covers always run), and run them unless run is false. Review unmapped paths even when selected is zero. unmapped lists the first 10 and unmappedCount gives the total. A run with no registered checks or a failed gate returns an error. Set strict to require comparable base checks, explicit coverage and a nonempty selection. Empty suites and reproduced bugs also fail strict runs.",
      inputSchema: { repo: repoArg, base: z.string().optional(), run: z.boolean().optional().describe("default true"), strict: z.boolean().optional() },
    },
    async ({ repo, base, run, strict }, extra) => {
      try {
        const res = await performAffected(repoOf(repo), {
          base: given(base), run: run !== false, strict, wrap: (fn) => cancellable(extra, fn),
        });
        const summary = {
          base: res.base ?? "(none found)",
          changedFiles: res.changed.length,
          selected: res.selected,
          mergeBase: res.mergeBase,
          commits: res.commits,
          fallback: res.fallback,
          unmapped: res.unmapped.slice(0, 10),
          unmappedCount: res.unmapped.length,
          issues: res.issues,
          error: res.error,
          affected: res.affected.map((a) => ({ id: a.check.id, because: a.because })),
          skipped: res.unaffected.map((c) => c.id),
          results: res.results?.map((entry) => ({
            id: entry.checkId,
            passed: entry.result.passed,
            gatePassed: gatePassed(entry),
            noTests: entry.noTests,
            unconfirmedTests: entry.unconfirmedTests,
            incompleteOutput: entry.incompleteOutput,
            ...(entry.reproduces && !entry.noTests && !entry.unconfirmedTests && !entry.incompleteOutput
              ? {
                  reproduces: entry.reproduces,
                  note: entry.result.passed ? "now passes; the bug looks fixed, so it fails the gate. Clear reproduces and re-prove it." : showsBug(entry) ? "fails as expected: the bug still reproduces" : `fails, but not the bug: ${entry.notReproduced}`,
                }
              : {}),
            exitCode: entry.result.exitCode,
            ...ending(entry.result),
            durationMs: entry.result.durationMs,
            tail: entry.result.passed || showsBug(entry) ? undefined : entry.result.tail,
          })),
        };
        return res.error || summary.results?.some((r) => !r.gatePassed) ? { ...json(summary), isError: true } : json(summary);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "check_can_fail",
    {
      title: "Prove a check can fail",
      description:
        "A check that has never failed proves nothing. Runs the check on the current code, applies a break, runs it again, and restores every touched file byte for byte. Give exactly one break: edits (find/replace in files), patch (unified diff), or againstRef (put tracked product files back to a ref such as main while keeping test files, which shows a bug-fix test fails without the fix; untracked files are left alone and listed). Verdicts: can-fail, never-fails, baseline-fails, inverted, wrong-reason (the broken output does not match expect, the broken run timed out, or without expect it crashed while loading; the cause is in crash), flaky (runs disagree, or the unbroken side fails again after the restore because a run left state behind; set times to 3 or more for e2e checks). no-tests: a run ran no tests, such as a test filter that matches nothing; the line that shows it is in crash. Only can-fail and reproduces record a proof. For a check registered with reproduces, the break is a candidate fix and the verdicts are reproduces (fails now, passes with the fix), does-not-reproduce, and fix-fails. On can-fail with a checkId, the registry records it. It first waits for run_check, run_affected_checks, and check_determinism calls already running in the repo, and those refuse while it runs. The working tree is modified during the run and restored byte for byte, so do not edit files in parallel. Run it on the real repo, not a copy: the proof is recorded in this repo's .verify/checks.json.",
      inputSchema: {
        repo: repoArg,
        checkId: z.string().optional(),
        command: z.string().optional(),
        name: z.string().optional(),
        description: z.string().optional().describe("the break in plain words, e.g. 'the lease check is removed'"),
        edits: z.array(z.object({ file: z.string(), find: z.string(), replace: z.string(), all: z.boolean().optional() })).optional(),
        patch: z.string().optional(),
        againstRef: z.string().optional().describe("For an existing failure, pass an ancestor, times of at least 2 and a specific expect. Read comparison.status. A match on the base never clears a failure."),
        keep: z.array(z.string()).optional().describe("globs kept at current content with againstRef; defaults to test paths and dependency and test-runner files such as package.json, lockfiles, and vitest or pytest config. .verify/ always stays as it is"),
        timeoutSeconds: z.number().int().positive().max(MAX_TIMEOUT_SECONDS).optional(),
        expect: z.string().optional().describe("regular expression every broken run's output must match, so the check fails for the reason it claims. A check's own expect always applies: this one can only add to it, and the proof is recorded for the check's expect"),
        times: z.number().int().min(1).max(50).optional().describe("run each side this many times (default 1); use 3 or more for e2e checks"),
      },
    },
    async (args, extra) => {
      try {
        const { repo, checkId, command, name, description, patch, againstRef, expect, ...rest } = args;
        // An empty expect here means left out, so the check's own expect still applies.
        const input = { ...rest, checkId: given(checkId), command: given(command), name: given(name), description: given(description), patch: given(patch), againstRef: given(againstRef), expect: given(expect) };
        // A signal during the broken pass ends the server before the call returns: its log gets what happened.
        const res = await cancellable(extra, () => checkCanFail(repoOf(repo), input, { onStop: (message) => void (!process.stderr.destroyed && process.stderr.write(`${message}\n`)) }));
        const e = res.entry;
        // A file that was not put back may still hold the break, so the call failed whatever the verdict.
        const after = e.comparison?.afterRestore;
        const comparison = e.comparison && { ...e.comparison, afterRestore: after && { passed: after.passed, exitCode: after.exitCode, ...ending(after) } };
        const result = json({ verdict: e.verdict, explanation: res.explanation, comparison, brokenFiles: e.brokenFiles, restored: e.restored, crash: e.crash, times: e.times, cleanPasses: e.cleanPasses, brokenPasses: e.brokenPasses, clean: { passed: e.clean.passed, exitCode: e.clean.exitCode, ...ending(e.clean), tail: e.clean.passed ? undefined : e.clean.tail }, broken: e.broken && { passed: e.broken.passed, exitCode: e.broken.exitCode, ...ending(e.broken), tail: e.broken.tail }, ...(e.rerun ? { unbrokenAgain: { passed: e.rerun.passed, exitCode: e.rerun.exitCode, ...ending(e.rerun), tail: e.rerun.tail } } : {}) });
        return e.restored ? result : { ...result, isError: true };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "restore_interrupted_break",
    {
      title: "Restore files after an interrupted fail-first run",
      description:
        "If a check_can_fail run was killed mid-break, or could not put a file back, restore the files it changed from its backups. A file that changed while the break was on disk is left as it is and listed in unresolved; checks refuse until you settle it. Ask the person, then call again with resolve: original (put back what it held before the run) or keep (keep it as it is now). retry: true means a restore failed; fix the cause and call again. When an error says va cannot see the process behind a lock file or check-run record (another machine, or a container with its own hostname), ask the person whether that process is gone, and only then pass that file as forceStale.",
      inputSchema: {
        repo: repoArg,
        resolve: optionalChoice(["original", "keep"]).describe("only for files in unresolved, and only after the person chose"),
        forceStale: z.string().optional().describe("a lock file or check-run record an error named, such as .verify/can-fail.lock/3.json; only after the person confirms its process is gone"),
      },
    },
    async ({ repo, resolve, forceStale }) => {
      try {
        const r = recoverInterruptedBreak(repoOf(repo), { resolve, forceStale: given(forceStale) });
        return r.retry || r.unresolved.length ? { ...json(r), isError: true } : json(r);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "check_determinism",
    {
      title: "Check that runs repeat exactly",
      description:
        "Run one command several times, or several commands (for example the same replay in Node and in a browser), and compare their output line by line. Pass againstRef (for example main) to also run in a clean temporary git worktree at that ref for differential testing of a refactor. Use match to compare only lines such as 'frame 12 hash ab12' and ignore to drop timing lines. Reports the first differing line. Matching output counts only when every run exits with expectExit (default 0). Refuses while a check_can_fail run is active or may have left a break on disk.",
      inputSchema: {
        repo: repoArg,
        commands: z.array(z.string()).min(1),
        times: z.number().int().min(1).max(MAX_TIMES).optional(),
        againstRef: z.string().optional().describe("compare the current working tree against a clean temporary git worktree checked out at this ref (e.g. main) for differential testing"),
        match: z.string().optional().describe("regex; only matching lines (or the first capture group) are compared"),
        ignore: z.array(z.string()).optional(),
        files: z.array(z.string()).optional().describe("files the command writes, repo-relative or absolute, hashed after each run; a file missing after every run, or never written, makes the verdict inconclusive"),
        includeStderr: z.boolean().optional(),
        name: z.string().optional(),
        timeoutSeconds: z.number().int().positive().max(MAX_TIMEOUT_SECONDS).optional(),
        expectExit: z.number().int().optional().describe("exit code every run must end with; default 0. Set it when the command fails on purpose, such as a script that reproduces a known bug"),
      },
    },
    async (args, extra) => {
      try {
        const { repo, againstRef, match, name, ...rest } = args;
        const e = await cancellable(extra, () => checkDeterminism(repoOf(repo), { ...rest, againstRef: given(againstRef), match: given(match), name: given(name) }));
        return json({
          verdict: e.verdict,
          reason: e.reason,
          divergence: e.divergence,
          ...(e.againstRef ? { againstRef: e.againstRef, againstCommit: e.againstCommit } : {}),
          runs: e.runs.map((r) => ({
            label: r.label,
            digest: r.digest,
            lines: r.lines,
            exitCode: r.result.exitCode,
            passed: r.result.passed,
            ...ending(r.result),
          })),
          ...(e.unexpectedExit !== undefined ? { next: `If exit code ${e.unexpectedExit} is expected, call again with expectExit: ${e.unexpectedExit}.` } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "record_artifact",
    {
      title: "Keep a screenshot, video, or transcript as evidence",
      description: "Copy a file (screenshot, video, GIF, terminal transcript, log) into the current evidence run with a label, the feature it covers, and what it proves. It appears in evidence_report, and publish_evidence can push it to GitHub. Images and video are kept as they are. In a text file, credentials are replaced with *** in the copy kept, as the report shows them; masked: true and maskedValues say how many. Refuses files that look like secrets (.env files and their backups, keys, kubeconfig, credential files such as credentials.json, auth.json, oauth_creds.json, google_accounts.json, and agents' sign-in files, HAR files, a browser's saved session, anything in folders such as .ssh, .aws, .codex, .gemini, .auth, or .config/gh), va's own command logs, and data it cannot mask: archives (a Playwright trace is a zip), databases, packet captures, PDFs, and other binary files. The error says what to attach instead.",
      inputSchema: {
        repo: repoArg,
        path: z.string().describe("absolute or repo-relative path"),
        label: z.string(),
        feature: z.string().optional().describe("feature id from the verify skill's feature map"),
        proves: z.string().optional().describe("what this artifact shows, in one sentence"),
      },
    },
    async ({ repo, feature, proves, ...rest }) => {
      try {
        return json(recordArtifact(repoOf(repo), { ...rest, feature: given(feature), proves: given(proves) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "record_note",
    {
      title: "Record what was not verified, or a finding",
      description: "Add a line to the evidence run. kind not-verified lists gaps (required before merge); finding records a bug the checks found; note is anything else.",
      inputSchema: { repo: repoArg, kind: z.enum(["not-verified", "finding", "note"]), text: z.string() },
    },
    async ({ repo, kind, text: t }) => {
      try {
        return json(recordNote(repoOf(repo), kind, t));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "evidence_report",
    {
      title: "Write the PR evidence report",
      description: "Build a Markdown report from the current evidence run: check results, fail-first proofs, determinism results, screenshots and videos, findings, changed test and check files (with re-proof status against base), and what was not verified. Writes REPORT.md in the run folder and returns the Markdown for the PR body. close: true starts a fresh run afterwards when the run reported is the current one. Right after a close, while the new run is empty, it reports the run just closed again, so notVerified or findings passed then join those results. Passing the same notVerified or findings again does not list them twice.",
      inputSchema: {
        repo: repoArg,
        runId: z.string().optional(),
        base: z.string().optional().describe("base ref (e.g. main) to compare changed test and check files against"),
        notVerified: z.array(z.string()).optional(),
        findings: z.array(z.string()).optional(),
        close: z.boolean().optional(),
      },
    },
    async ({ repo, runId, base, ...rest }) => {
      try {
        const opts = { ...rest, runId: given(runId), base: given(base) };
        const r = buildReport(repoOf(repo), opts);
        const closed = closeLine(r, opts.close);
        return text(`Report written to ${r.path} (${r.entries} entries).${closed ? ` ${closed}` : ""}\n\n${r.markdown}`, r.path);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "new_evidence_run",
    {
      title: "Start a fresh evidence run",
      description: "Start a new evidence run so the next report covers only new work.",
      inputSchema: { repo: repoArg },
    },
    async ({ repo }) => {
      try {
        return json(startRun(repoOf(repo)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "publish_evidence",
    {
      title: "Push evidence so it renders in a PR",
      description:
        "Push REPORT.md and the recorded artifacts to the branch verify-evidence/<run> on the GitHub remote (without touching the working tree), and return the report with image links that render in a PR body. Without runId it publishes the current run, or, while that is still empty, the run evidence_report with close: true just closed. Publishing the same run again adds a commit on top, so earlier links keep working. This pushes to a remote. Without confirm it returns the plan: the remote, the branch, every artifact with the file it came from and what va masked in it, the artifacts for the person to look at with what va did to each (unmasked), and a fingerprint. Show the person that plan, and only after they agree call again with confirm: true and the plan's fingerprint. If the evidence changed since, nothing is pushed.",
      inputSchema: {
        repo: repoArg,
        runId: z.string().optional(),
        remote: z.string().optional(),
        base: z.string().optional(),
        confirm: z.boolean().optional(),
        fingerprint: z.string().optional().describe("the fingerprint of the plan the person approved; required with confirm"),
      },
      annotations: { openWorldHint: true },
    },
    async ({ repo, runId: runArg, remote: remoteArg, base: baseArg, confirm, fingerprint }, extra) => {
      try {
        const root = repoOf(repo);
        const runId = given(runArg);
        const remote = given(remoteArg);
        const base = given(baseArg);
        if (!confirm) {
          const plan = planPublish(root, { runId, remote, base });
          const result = {
            plan,
            next: `Show the person the remote, the branch, and every artifact with its source. Name each artifact in unmasked with its why: va cannot vouch that it holds no credential (an image or video it cannot read, or text, whose masking covers common formats, not every one), so the person decides whether it can be shared. If they agree, call again with confirm: true and fingerprint: "${plan.fingerprint}".`,
          };
          // The person approves what they see. A plan cut to fit would hide artifacts its fingerprint
          // still covers, so a plan too long to show whole comes with no fingerprint.
          if (capResult(result) !== result) {
            return fail(
              new Error(
                `This plan pushes ${plan.artifacts.length} artifacts to ${plan.remote} as ${plan.branch}, too many to show here whole, so it carries no fingerprint. Run va publish from the repo to show the person the whole plan, then va publish --yes --plan <fingerprint> once they agree. Or start a new run with fewer artifacts.`,
              ),
            );
          }
          return json(result);
        }
        if (!fingerprint) return fail(new Error("Pass the fingerprint of the plan the person approved. Call publish_evidence without confirm to get the plan, and show it to them first."));
        // Cancelling the call, or the client going away, stops git push.
        const r = await cancellable(extra, () => publishEvidence(root, { runId, remote, base, fingerprint }));
        const pushed =
          r.status === "unchanged"
            ? `Nothing new since the earlier push. ${r.branch} on ${r.remote} is still at ${r.commit.slice(0, 10)}.`
            : `Pushed ${r.files.length} files to ${r.remote} as ${r.branch} (${r.commit.slice(0, 10)})${r.previous ? `, on top of the earlier push (${r.previous.slice(0, 10)})` : ""}.`;
        return text(`${pushed} The report with links is in ${r.reportPath}.\n\n${r.markdown}`, r.reportPath);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "verification_drift",
    {
      title: "Find checks that no longer match the code",
      description:
        "For each registered check, compare its covered files between its sync commit and now. needs-review means the code under the check changed and the check may describe code that no longer exists; a stale pass looks like proof but is not. Also reports checks never seen failing (failFirst never), checks whose proof ran with another command, expect, or reproduces than checks.json now has (failFirst redefined), checks whose only fail-first proof ran on code that has changed since (failFirstOn older-code; prove them again with check_can_fail), and structural problems in verify-* skills and their feature maps.",
      inputSchema: { repo: repoArg },
      annotations: { readOnlyHint: true },
    },
    async ({ repo }) => {
      try {
        return json(verificationDrift(repoOf(repo)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doctor",
    {
      title: "Check which verification tools are ready",
      description: "Report which tools each lane needs and whether they are installed (Playwright and browsers, e2e, Java/Docker and TLC, Lean, Quint, Kani, Hypothesis, fast-check, pstack skills), with the command to fix each gap, plus which agents have Verify Anything registered.",
      inputSchema: { repo: repoArg },
      annotations: { readOnlyHint: true },
    },
    async ({ repo }) => {
      try {
        return json(runDoctor(repoOf(repo, { anyFolder: true })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerPrompt(
    "set_up_verification",
    {
      title: "Set up verification for this repo",
      description: "Get a green gate that runs every check and drives the real app within minutes, prove each check can fail, then cover every promise users rely on and deepen lane by lane as time allows.",
      argsSchema: { focus: z.string().optional().describe("an area or bug to start with") },
    },
    ({ focus }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Set up verification for this repository with Verify Anything, following the verify-anything skill.",
              given(focus) ? `Start with: ${focus}.` : "",
              "1. Run date and note the time. Unless I gave a budget, hand off a first pass within 30 minutes; stop adding checks once two thirds of it is gone.",
              `2. Fast path, in the first 10 minutes: read the README, scripts, and tests, and call survey_repo. Install and run the existing tests. Write ./verify.sh (or use the repo's own verify command) that runs every check in order and fails when any fails. It calls each check's own command, never va, so it runs in CI and on a fresh clone without va. Script one real drive of the app's entry point, started the way the README says with default settings, and add it to verify.sh. If the app has a web UI, the drive is a real browser drive that loads the page, does the main action, and checks the main control with expectOnScreen and pressOnScreen from ${ONSCREEN_HELPER}; an HTTP drive alone does not finish the fast path. If users install it (a bin, a published entry point, an install step), the drive packs it, installs it into a fresh prefix or venv, and runs the installed command from outside the checkout, as the recipes under "Installed the way users get it" in ${E2E_FILE} show. register_check each command with its lane, covers, and proves, then run ./verify.sh and see it pass.`,
              "3. Prove each check once with check_can_fail: one realistic break, expect set to the failure it exists to report, and times: 3 for e2e checks. For new or suspect checks, verify stability with run_check using repeat (va run --check <id> --repeat 5). Never plant a break by hand. If a run is cut off, call restore_interrupted_break first.",
              "4. Run va plan --write with the CLI, which prints a short summary and saves the full plan to .verify/PLAN.md, or call plan_verification with write: true. Run doctor only when a lane needs a tool you lack. Write .verify/PROMISES.md starting with the top 3 to 5 user-facing promises in the first pass (or all if five or fewer): one row for each thing the README, the docs, or the UI tells a user, naming the check and the assertion that would fail if it broke, or `not covered`. Fill the gaps, and update each row as its assertion lands:",
              "- Each row gets its own break. Name the plausible wrong rule a later change could slip in (accent folding dropped while search still matches another field such as email, < for <= at a limit, the machine's locale or time zone), and assert with inputs where that rule gives a different answer, not only the README's example. Then check_can_fail with the wrong rule planted and expect set to the row's assertion, and write the break in the row. Run several of these proofs in one shell command with the CLI.",
              "- Every price, total, count, and date on screen: assert the exact text against a value the test computes from the README's rule, with inputs where a wrong rule gives a different answer.",
              "- A restart: make every kind of write (create, edit, delete one from the middle), restart, check that the state is unchanged, then create an item and check that its id is new.",
              `- In a web app, the key controls on screen at desktop and phone sizes: copy ${ONSCREEN_HELPER} into the repo unchanged and use expectOnScreen and pressOnScreen, never toBeVisible().`,
              "5. Deepen, most valuable first: run-time behavior, determinism (check_determinism, including againstRef for refactors), property and stateful tests, then formal models (run TLA+ specs interactively with va formal; in verify.sh and register_check call a repo-owned TLC command and pass bounds). Add each check to verify.sh, register_check it, and prove it with check_can_fail.",
              `6. A check that fails because the product is wrong becomes a repro check: register_check it with reproduces, prove it with check_can_fail using a candidate fix, and keep the gate green. In verify.sh, run its command through the repro wrapper in ${SKILL_FILE} (step 5), which passes while the bug reproduces and fails once it looks fixed, not through va run.`,
              "7. Hand off: run ./verify.sh twice, then after the last edit to tests or verify.sh rerun affected checks (and any invalidated proofs) with run_affected_checks and check_can_fail so recorded evidence is current on the final files (or list stale proofs in notVerified). Add the Verification section to AGENTS.md from the plan's rulesSection, and write the verify skill under .agents/skills/verify-<app>/. Check that every row with an assertion names the break that proved it, record_artifact .verify/PROMISES.md with the label Promise table, then evidence_report with notVerified listing what you did not verify, including each promise marked not covered, and close: true. Do not commit or push unless I ask. After I commit, sync each check with sync_check.",
              CLI_LINE,
              COST_LINE,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "verify_change",
    {
      title: "Verify my change and bring back proof",
      description: "Start a fresh evidence run, run the affected checks, drive the changed feature, prove new tests fail first, write the PR evidence, and publish it only after I approve the plan.",
      argsSchema: { base: z.string().optional().describe("base branch, e.g. main") },
    },
    ({ base: baseArg }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Verify the current change with Verify Anything and bring back proof, following the verify-anything skill.",
              "1. Call new_evidence_run before you run anything, so the report holds only this change's results.",
              `2. Call run_affected_checks${given(baseArg) ? ` with base ${baseArg}` : ""}. Fix or report every failure; never weaken a check to pass. For a flaky-prone or e2e fix, verify stability with run_check using repeat.`,
              "3. Drive the changed feature through the repo's verify-<app> skill. Keep screenshots, video, or transcripts with record_artifact, naming the feature and what each shows. If the change alters what a user is told, update its row in .verify/PROMISES.md and the assertion with it, and prove the row again with its break.",
              `4. For every new or changed test, call check_can_fail. For a bug fix, use againstRef${given(baseArg) ? ` ${baseArg}` : " with the base branch"} so the test is shown failing without the fix. For a pure refactor, also compare behavior against the base commit with check_determinism using againstRef${given(baseArg) ? ` ${baseArg}` : ""}.`,
              "5. If the change touched code a formal or determinism check covers, rerun that check.",
              `6. Call evidence_report${given(baseArg) ? ` with base ${baseArg},` : " with"} notVerified listing what you did not cover and close: true (the report lists detected test files and substantive check changes in the diff). Check runner output for individual tests. Put the Markdown in the PR body.`,
              "7. To make images render, call publish_evidence without confirm and show me the plan: the run, the remote, the branch, and every artifact with its source. Only after I agree, call it again with confirm: true and that plan's fingerprint.",
              CLI_LINE,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "maintain_verification",
    {
      title: "Bring verification back in line with the code",
      description: "Find drifted checks and stale feature maps, update them from the code, and prove they still fail on a break.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Bring this repo's verification back in line with the code using Verify Anything.",
              "1. Call verification_drift. Go through every check by its status:",
              "- needs-review: read every change to its covered files since the sync and decide: no effect, the check no longer describes the code, the promise changed on purpose (cite the evidence), or the promise may be broken.",
              "- uncommitted: covered files have uncommitted changes. Review them as for needs-review. Sync only after they are committed.",
              "- unknown: read the reason. No sync commit, or a sync commit left behind by a squash merge or rebase: read the covered code as it is now, rerun the check, and treat it as needs-review. Covers that match no file: fix the covers with register_check first. Not a git repository: drift cannot be checked; say so.",
              "- in-sync: nothing changed under it. Rerun it before you cite it as proof.",
              "- failFirst never: the check has never been seen failing. Prove it with check_can_fail before you count it.",
              "- failFirstOn older-code: the check was seen failing, but its covered code changed since that proof. Prove it again with check_can_fail before you cite it as proof.",
              "- failFirst redefined: the check's command, expect, or reproduces in checks.json changed since its proof, so that proof is not about the check as it is now. Read the change, then prove the check again with check_can_fail before you count it.",
              "2. Update the check from the code, not from the result. Rerun it. A pass must be re-proven with check_can_fail; a failure must be replayed against the real code to tell drift from a bug.",
              "3. Fix feature map problems it lists, and drive every mapped feature once live.",
              "4. sync_check only checks you reran and confirmed. Report per check: in sync, updated, bug, or blocked. Keep verification edits separate from product fixes.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}

export async function runMcpServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // The client is gone once stdin ends, or once a reply cannot be written. Stop the commands still
  // running, wait for can-fail to put files back, and exit, instead of running them to the end.
  let gone = false;
  const leave = (): void => {
    if (gone) return;
    gone = true;
    leaving.abort();
    void whenIdle(30_000).then(() => process.exit(0));
  };
  process.stdin.on("end", leave);
  process.stdin.on("close", leave);
  process.stdout.on("error", leave);
}
