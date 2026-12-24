import type { Survey } from "./core/types.js";
import type { VerificationPlan } from "./core/plan.js";
import { emptyRunReason, proofOf, type DriftReport, type Registry, type AffectedResult } from "./core/checks.js";
import type { DoctorReport } from "./core/doctor.js";
import { showsBug, type CheckEntry, type DeterminismEntry, type OutputSummary } from "./core/evidence.js";
import type { CanFailResult, RecoveryResult } from "./core/canFail.js";
import { describeOutcome, type FormalConfigResult, type FormalResult } from "./core/formal.js";
import type { ActionResult, SetupAction } from "./setup/clients.js";
import { clientLabel } from "./setup/clients.js";

/** Whether text for this stream gets color: only for a terminal, and never with NO_COLOR set. */
const colorFor = (stream: NodeJS.WriteStream): boolean => Boolean(stream.isTTY) && !process.env.NO_COLOR;
const wrapFor =
  (stream: NodeJS.WriteStream) =>
  (open: number, close: number) =>
  (s: string): string =>
    colorFor(stream) ? `\x1b[${open}m${s}\x1b[${close}m` : s;
// These color text for stdout. Text for stderr uses `onStderr`, which decides by stderr.
const wrap = wrapFor(process.stdout);
export const bold = wrap(1, 22);
export const dim = wrap(2, 22);
export const red = wrap(31, 39);
export const green = wrap(32, 39);
export const yellow = wrap(33, 39);
export const cyan = wrap(36, 39);

/** Colors for text written to stderr, on only when stderr is a terminal. */
export const onStderr = { red: wrapFor(process.stderr)(31, 39), dim: wrapFor(process.stderr)(2, 22) };

/** The "error" that starts a line on stderr. */
export function errorLabel(): string {
  return onStderr.red("error");
}

/**
 * Text from the repo, such as a check's command from checks.json or a file name, with control characters
 * and bidirectional marks written as escapes. A terminal would act on them instead: `\x1b[8m` hides the
 * rest of a command from the person reviewing it.
 */
export function show(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => {
    const code = c.charCodeAt(0);
    return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/** Like show(), for text of several lines: control characters become escapes and the line breaks stay. */
export function showLines(text: string): string {
  return text.split("\n").map(show).join("\n");
}

/**
 * A copy of a value built from the repo, such as a survey, with every string in it passed through show(),
 * for a formatter that prints its fields: file names, script text, and claims built from them.
 */
export function showAll<T>(value: T): T {
  if (typeof value === "string") return show(value) as T;
  if (Array.isArray(value)) return value.map((v) => showAll(v)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, showAll(v)])) as T;
  return value;
}

function ms(n: number): string {
  return n < 1000 ? `${n}ms` : `${(n / 1000).toFixed(1)}s`;
}

export function formatSurvey(survey: Survey): string {
  const s = showAll(survey);
  const out: string[] = [];
  out.push(bold(`${s.name}`) + dim(`  ${s.root}`));
  out.push(`${s.files.total} files${s.files.truncated ? " (truncated)" : ""}. ${s.languages.slice(0, 4).map((l) => `${l.name} ${l.files}`).join(", ") || "no code files"}.${s.packageManager ? ` Package manager: ${s.packageManager}.` : ""}`);
  const at = s.git.head ? `${s.git.branch ?? "detached"} @ ${s.git.head.slice(0, 10)}` : `${s.git.branch ?? "(no branch)"}, no commits yet`;
  if (s.git.isRepo) out.push(dim(`git ${at}${s.git.dirtyFiles ? `, ${s.git.dirtyFiles} uncommitted` : ""}${s.git.remote ? `, ${s.git.remote}` : ""}`));
  out.push("", bold("What a user touches"));
  if (!s.surfaces.length) out.push("  unknown");
  for (const surf of s.surfaces) out.push(`  ${surf.primary ? green("primary ") : "        "}${surf.kind.padEnd(10)} ${surf.claim} ${dim(surf.evidence.map((e) => `${e.path}${e.line ? `:${e.line}` : ""}`).slice(0, 2).join(", "))}`);
  if (s.frameworks.length) out.push("", bold("Frameworks"), "  " + [...new Set(s.frameworks.map((f) => f.claim))].join(", "));
  const cmds = s.commands.filter((c) => c.purpose !== "other").slice(0, 12);
  if (cmds.length) {
    out.push("", bold("Commands"));
    for (const c of cmds) out.push(`  ${c.purpose.padEnd(9)} ${c.command}`);
  }
  out.push("", bold("Tests"), `  ${s.testing.testFiles} test files. ${[...new Set(s.testing.frameworks.map((f) => f.claim))].join(", ") || "No test framework found."}`);
  out.push("", bold("Existing verification"));
  if (!s.verification.length) out.push("  none found");
  for (const v of s.verification) out.push(`  ${v.claim} ${dim(v.evidence.map((e) => e.path).slice(0, 2).join(", "))}`);
  out.push("", bold("Agent rules"));
  if (!s.agentRules.length) out.push("  no AGENTS.md, CLAUDE.md, or GEMINI.md");
  for (const r of s.agentRules) out.push(`  ${r.path}${r.mentionsVerification ? "" : dim("  (says nothing about verification)")}`);
  if (s.ci.length) {
    out.push("", bold("CI"));
    for (const c of s.ci) out.push(`  ${c.path}${c.runs.length ? dim(`  ${c.runs.slice(0, 3).join(" | ")}`) : ""}`);
  }
  const hs = (title: string, list: Survey["hotspots"]["formal"]): void => {
    if (!list.length) return;
    out.push("", bold(title));
    for (const h of list.slice(0, 5)) out.push(`  ${h.path} ${dim(`(${[...new Set(h.signals.map((x) => x.signal))].slice(0, 3).join(", ")})`)}`);
  };
  hs("Formal candidates (ordering, retries, money, privileges)", s.hotspots.formal);
  hs("Determinism candidates (random numbers, clocks)", s.hotspots.nondeterminism);
  hs("Property-test candidates (pure logic)", s.hotspots.pure);
  if (s.unknowns.length) {
    out.push("", bold(yellow("Unknowns")));
    for (const u of s.unknowns) out.push(`  - ${u}`);
  }
  return out.join("\n");
}

const VERDICT_COLOR: Record<string, (s: string) => string> = {
  present: green,
  recommended: yellow,
  optional: cyan,
  skip: dim,
};

export function formatPlan(plan: VerificationPlan, writtenTo?: string): string {
  const p = showAll(plan);
  const written = writtenTo === undefined ? undefined : show(writtenTo);
  const out: string[] = [bold(`Verification plan for ${p.name}`), "", p.summary, ""];
  for (const l of p.lanes) {
    const c = VERDICT_COLOR[l.verdict] ?? ((s: string) => s);
    out.push(`${c(l.verdict.padEnd(12))}${bold(l.lane.padEnd(12))}${l.title}`);
    if (l.verdict !== "skip") out.push(dim(`            ${l.why}`));
    if (l.verdict === "recommended" && l.tools[0]) out.push(dim(`            Tool: ${l.tools[0].name}${l.tools[0].setup ? ` (${l.tools[0].setup})` : ""}`));
  }
  if (p.unknowns.length) {
    out.push("", bold(yellow("Unknowns")));
    for (const u of p.unknowns) out.push(`  - ${u}`);
  }
  out.push("");
  out.push(written ? `Full plan with steps and evidence: ${written}` : dim("Run with --write to save the full plan (steps, evidence, tools, draft AGENTS.md section) to .verify/PLAN.md."));
  out.push(dim("Next: ask your agent to \"set up verification for this repo\", or run `va plan --json` for the machine-readable plan."));
  return out.join("\n");
}

/** For a proof that ran as another check than checks.json now defines (proofOf). */
const REDEFINED = "proof is for another command, expect, or reproduces; prove it again with va can-fail";

export function formatChecks(reg: Registry, drift?: DriftReport): string {
  if (!reg.checks.length) return "No checks registered. Add one with: va checks add <id> --lane <lane> --covers 'src/**' -- <command>";
  const out: string[] = [];
  for (const c of reg.checks) {
    const d = drift?.checks.find((x) => x.id === c.id);
    const proof = d?.failFirst ?? proofOf(c);
    const ff = proof === "never" ? yellow("never seen failing") : proof === "redefined" ? yellow(REDEFINED) : d?.failFirstOn === "older-code" ? yellow("seen failing on older code") : green("seen failing");
    const sync = d ? (d.status === "in-sync" ? green("in sync") : d.status === "needs-review" ? yellow("needs review") : d.status === "uncommitted" ? yellow("uncommitted changes") : dim("sync unknown")) : "";
    out.push(`${bold(show(c.id))} ${dim(`[${show(c.lane)}]`)} ${ff}${sync ? `, ${sync}` : ""}`);
    out.push(`  ${show(c.command)}`);
    if (c.covers.length) out.push(dim(`  covers ${show(c.covers.join(", "))}`));
    if (c.proves) out.push(dim(`  proves: ${show(c.proves)}`));
    if (c.bounds) out.push(dim(`  bounds: ${show(c.bounds)}`));
    if (c.reproduces) out.push(yellow(`  reproduces: ${show(c.reproduces)}`));
  }
  return out.join("\n");
}

/** `runId` names the evidence run the output was saved in, so the printed path opens from the repo root. */
export function formatCheckEntry(e: CheckEntry, runId?: string): string {
  const warning = e.incompleteOutput ? "output truncated" : e.noTests ? "no tests" : e.unconfirmedTests ? "test execution unconfirmed" : undefined;
  if (warning) {
    const dir = `.verify/runs/${runId ?? "..."}`;
    const detail = e.noTests && !e.incompleteOutput ? ` (${show(e.noTests)})` : "";
    const out = [
      `${yellow(warning)} ${bold(show(e.name))}${detail} ${dim(ms(e.result.durationMs))}`,
      dim(`  output: ${dir}/${e.result.stdout}`),
      dim(`  stderr: ${dir}/${e.result.stderr}`),
    ];
    if (e.startedIn && runId) out.push(`  Run ${e.startedIn} was closed while this ran, so this result is in run ${runId}.`);
    return out.join("\n");
  }
  if (e.flaky) {
    const rate = e.reproduces
      ? `reproduced ${e.reproduced ?? 0} of ${e.repeat}${e.passes ? `, passed ${e.passes} of ${e.repeat}` : ""}`
      : `passed ${e.passes ?? 0} of ${e.repeat}`;
    const out = [`${red("flaky")} ${bold(show(e.name))} ${yellow(`(${rate})`)} ${dim(ms(e.result.durationMs))}`];
    if (e.notReproduced) out.push(yellow(`  ${show(e.name)} failed, but not the bug: ${show(e.notReproduced)}`));
    if (e.result.tail) out.push(dim(e.result.tail.split("\n").map((l) => `  ${l}`).join("\n")));
    out.push(dim(`  output: .verify/runs/${runId ?? "..."}/${e.result.stdout}`));
    if (e.startedIn && runId) out.push(`  Run ${e.startedIn} was closed while this ran, so this result is in run ${runId}.`);
    return out.join("\n");
  }
  if (showsBug(e)) {
    // A repro check fails on purpose until the bug is fixed.
    const rep = e.repeat && e.repeat > 1 ? ` (${e.reproduced ?? e.repeat} of ${e.repeat})` : "";
    const out = [
      `${yellow("reproduces")} ${bold(show(e.name))}${rep}: ${show(e.reproduces ?? "")} ${dim(ms(e.result.durationMs))}`,
      dim(`  output: .verify/runs/${runId ?? "..."}/${e.result.stdout}`),
    ];
    if (e.startedIn && runId) out.push(`  Run ${e.startedIn} was closed while this ran, so this result is in run ${runId}.`);
    return out.join("\n");
  }
  const status = e.result.passed ? green("pass") : red(e.result.timedOut ? "timed out" : e.result.spawnError ? "could not start" : `FAIL (exit ${e.result.exitCode ?? e.result.signal})`);
  const rep =
    e.repeat && e.repeat > 1
      ? ` (${e.reproduces && !e.result.passed ? `${e.reproduced ?? 0} of ${e.repeat} reproduced` : `passed ${e.passes ?? 0} of ${e.repeat}`})`
      : "";
  const out = [`${status} ${bold(show(e.name))}${rep} ${dim(ms(e.result.durationMs))}`];
  if (e.reproduces && e.result.passed) out.push(yellow(`  ${show(e.name)} now passes; the bug looks fixed. Clear \`reproduces\` and re-prove it. Until then va run fails.`));
  if (e.notReproduced) out.push(yellow(`  ${show(e.name)} failed, but not the bug: ${show(e.notReproduced)}`));
  if (!e.result.passed && e.result.tail) out.push(dim(e.result.tail.split("\n").map((l) => `  ${l}`).join("\n")));
  out.push(dim(`  output: .verify/runs/${runId ?? "..."}/${e.result.stdout}`));
  if (e.startedIn && runId) out.push(`  Run ${e.startedIn} was closed while this ran, so this result is in run ${runId}.`);
  return out.join("\n");
}

export function formatAffected(res: AffectedResult, strict = false): string {
  const out = [`Base: ${show(res.base ?? "(none found)")}. ${res.fallback ? "Changed files unknown." : `${res.changed.length} changed files.`}`];
  if (strict && res.fallback) return out[0]!;
  const reason = emptyRunReason(res);
  if (!strict && reason) out.push(yellow(reason));
  else if (!strict && !res.affected.length) out.push(res.changed.length ? "No checks selected for these changes." : "No files changed. No checks selected.");
  if (res.unmapped.length) {
    const paths = res.unmapped.slice(0, 10).map((path) => show(path)).join(", ");
    out.push(yellow(`No check explicitly covers ${paths}${res.unmapped.length > 10 ? ` and ${res.unmapped.length - 10} more (see --json)` : ""}.`));
    if (!reason && !strict) out.push("Run the full project checks or update the registered paths.");
  }
  for (const a of res.affected) out.push(`  ${bold(show(a.check.id))} ${dim(`because ${show(a.because.slice(0, 3).join(", "))}${a.because.length > 3 ? ", ..." : ""}`)}`);
  if (res.unaffected.length) out.push(dim(`Not affected: ${show(res.unaffected.map((c) => c.id).join(", "))}`));
  return out.join("\n");
}

export function formatCanFail(r: CanFailResult): string {
  const e = r.entry;
  const head = e.comparison && e.comparison.status !== "inconclusive" ? red("comparison: " + e.comparison.status) : e.verdict === "can-fail" ? green("can fail") : e.verdict === "reproduces" ? green("reproduces") : red(e.verdict);
  const out = [`${head} ${bold(show(e.name))}`, `  ${show(r.explanation)}`];
  const side = (s: OutputSummary | undefined, passes: number | undefined): string =>
    !s ? "did not run" : e.times ? `passed ${passes} of ${e.times}${s.passed ? "" : `, last ${failEnd(s)}`}` : s.passed ? "pass" : failEnd(s);
  const again = e.rerun ? `, unbroken again: ${e.rerun.passed ? "pass" : failEnd(e.rerun)}` : "";
  const after = e.comparison?.afterRestore;
  if (e.comparison) {
    out.push(dim(`  current: ${side(e.clean, e.cleanPasses)}, base: ${side(e.broken, e.brokenPasses)}, files restored: ${e.restored ? "yes" : "NO"}, after restore: ${!after ? "did not run" : after.passed ? "pass" : failEnd(after)}`));
  } else {
    out.push(dim(`  unbroken: ${side(e.clean, e.cleanPasses)}, broken: ${side(e.broken, e.brokenPasses)}${again}, files restored: ${e.restored ? "yes" : "NO"}`));
  }
  if (e.verdict === "baseline-fails") out.push(dim(e.clean.tail.split("\n").map((l) => `    ${l}`).join("\n")));
  // The run that should have failed: the broken one, or for a repro check the one on the current code.
  const failing = e.reproduces ? e.clean : e.broken;
  if ((e.verdict === "wrong-reason" || e.crash) && failing) out.push(dim(failing.tail.split("\n").slice(0, 12).map((l) => `    ${l}`).join("\n")));
  return out.join("\n");
}

/** How a failed run ended: a timeout or a command that never started reads as that, not as "exit null". */
function failEnd(r: OutputSummary): string {
  if (r.timedOut) return `timed out after ${ms(r.durationMs)}`;
  if (r.spawnError) return "could not start";
  if (r.exitCode === null) return r.signal ? `killed by ${r.signal}` : "fail (no exit code)";
  return `fail (exit ${r.exitCode})`;
}

/** How one `va same` run ended, for its row. Empty for the usual case: exit 0 when 0 was expected. */
function runEnd(r: OutputSummary, expectExit: number): string {
  if (r.spawnError) return "could not start";
  if (r.timedOut) return "timed out";
  if (r.exitCode === null) return r.signal ? `killed by ${r.signal}` : "ended without an exit code";
  if (r.exitCode !== expectExit) return `exit ${r.exitCode}, expected ${expectExit}`;
  return r.exitCode === 0 ? "" : `exit ${r.exitCode}, as expected`;
}

export function formatDeterminism(e: DeterminismEntry): string {
  const head =
    e.verdict === "deterministic"
      ? green(e.againstRef ? "same" : "deterministic")
      : e.verdict === "nondeterministic"
        ? red(e.againstRef ? "differs" : "not deterministic")
        : yellow("inconclusive");
  const refLine = e.againstRef ? dim(`  against ${show(e.againstRef)}${e.againstCommit ? ` (${e.againstCommit.slice(0, 10)})` : ""}`) : undefined;
  const out = [`${head} ${show(e.reason)}`, ...(refLine ? [refLine] : [])];
  for (const r of e.runs) {
    const end = runEnd(r.result, e.expectExit ?? 0);
    out.push(dim(`  ${show(r.label).padEnd(20)} ${r.digest} ${r.lines} lines${end ? ` ${end}` : ""}`));
  }
  if (e.divergence) {
    out.push(`  ${show(e.divergence.a)}: ${show(e.divergence.aText)}`);
    out.push(`  ${show(e.divergence.b)}: ${show(e.divergence.bText)}`);
  }
  return out.join("\n");
}

export function formatDrift(d: DriftReport): string {
  const out: string[] = [];
  if (!d.checks.length) out.push("No registered checks.");
  for (const c of d.checks) {
    // Padded before coloring: color codes count as characters, so padding after left the column ragged.
    const [label, color] = c.status === "in-sync" ? ["in sync", green] : c.status === "needs-review" ? ["needs review", yellow] : c.status === "uncommitted" ? ["uncommitted", yellow] : ["unknown", dim];
    const s = color(label.padEnd(12));
    const proof = c.failFirst === "never" ? yellow("  never seen failing") : c.failFirst === "redefined" ? yellow(`  ${REDEFINED}`) : c.failFirstOn === "older-code" ? yellow("  seen failing on older code") : "";
    out.push(`${s} ${bold(show(c.id))} ${dim(`[${show(c.lane)}]`)}${proof}`);
    out.push(dim(`  ${show(c.reason)}`));
    for (const f of c.changedFiles.slice(0, 6)) out.push(dim(`    ${show(f)}`));
    for (const cm of c.commits.slice(0, 4)) out.push(dim(`    ${cm.sha.slice(0, 8)} ${show(cm.subject)}`));
  }
  if (d.featureMaps.length) {
    out.push("", bold("Verify skill problems"));
    for (const f of d.featureMaps) out.push(`  ${show(`${f.skill}: ${f.issue}`)}`);
  }
  return out.join("\n");
}

export function formatDoctor(report: DoctorReport): string {
  const r = showAll(report);
  const out: string[] = [];
  const areas = ["core", "e2e", "determinism", "property", "formal", "skills"] as const;
  for (const area of areas) {
    const ps = r.probes.filter((p) => p.area === area);
    if (!ps.length) continue;
    out.push(bold(area));
    for (const p of ps) {
      out.push(`  ${p.ok ? green("ok  ") : yellow("--  ")}${p.label} ${dim(p.detail)}`);
      if (!p.ok && p.remedy) out.push(dim(`        ${p.remedy}`));
    }
  }
  out.push(bold("agents"));
  for (const c of r.clients) {
    const copyIssueText = c.copyChanged
      ? c.copyProblem === "open"
        ? `the copy it starts at ${c.copyChanged} can be changed by other users`
        : c.copyProblem === "symlink"
          ? `the copy it starts at ${c.copyChanged} is a symbolic link`
          : c.copyProblem === "missing-marker"
            ? `the copy it starts at ${c.copyChanged} is missing its setup marker`
            : `the copy it starts at ${c.copyChanged} has changed`
      : undefined;
    const copyBlocksScript = Boolean(
      c.copyChanged &&
        (c.copyProblem === "symlink" || c.copyProblem === "open" || c.copyProblem === "missing-marker") &&
        (!c.commandMissing || c.commandMissing.startsWith(`${c.copyChanged}/`) || c.commandMissing.startsWith(`${c.copyChanged}\\`)),
    );
    const launcherIssue = copyBlocksScript
      ? copyIssueText
      : c.commandMissing
        ? `${c.commandMissing} no longer exists`
        : copyIssueText;
    const reg = c.disabled
      ? yellow(`registered, but turned off (${c.disabledReason ?? "enabled = false"})${launcherIssue ? `; ${launcherIssue}` : ""}`)
      : copyBlocksScript
        ? yellow(`registered, but ${copyIssueText}`)
        : c.commandMissing
          ? yellow(`registered, but ${c.commandMissing} no longer exists`)
          : copyIssueText
            ? yellow(`registered, but ${copyIssueText}`)
          : c.registration === "ours"
            ? green("registered")
            : c.registration === "none"
              ? dim(c.skill === "ours" ? "MCP optional" : "not registered")
              : c.registration === "foreign"
                ? yellow("has an entry setup did not write")
                : yellow(`config ${c.registration}`);
    const skill =
      c.skill === "ours"
        ? c.skillCurrent
          ? green("skill current")
          : c.skillEdited
            ? yellow("skill changed after setup")
            : yellow("skill outdated")
        : c.skill === "none"
          ? dim("no skill")
          : yellow("skill dir not ours");
    out.push(`  ${c.label.padEnd(12)} ${c.detected ? "detected" : dim("not detected")}, ${reg}, ${skill}`);
    if (c.disabled) {
      out.push(
        dim(
          c.disabledHint
            ? `        ${c.disabledHint}`
            : `        ${c.label} will not start it. Delete enabled = false from [mcp_servers.verifyanything] in ${c.configPath}, then restart ${c.label}.`,
        ),
      );
      if (c.commandMissing || c.copyChanged || c.throughNpx || c.commandOffSystemPath) {
        const extra =
          copyBlocksScript || (!c.commandMissing && c.copyChanged)
            ? c.copyProblem === "open"
              ? (c.copyProblemReason ?? `The copy at ${c.copyChanged} can be changed by other users`)
              : c.copyProblem === "symlink"
                ? `The copy at ${c.copyChanged} is a symbolic link (move it aside first)`
                : c.copyProblem === "missing-marker"
                  ? `The copy at ${c.copyChanged} is missing its setup marker (move it aside first)`
                  : `The copy at ${c.copyChanged} also changed`
            : c.commandMissing
              ? `${c.commandMissing} also no longer exists`
              : c.throughNpx
                ? "It also starts through npx"
                : `${c.commandOffSystemPath} is also not in /usr/bin or /bin`;
        out.push(dim(`        ${extra}. After re-enabling, run npx verifyanything@latest setup --mcp from your home folder to update the MCP entry.`));
      }
    } else if (copyBlocksScript) {
      const remedy =
        c.copyProblem === "open"
          ? (c.copyProblemReason ?? `${c.copyChanged} can be changed by other users. Tighten permissions on that path, then rerun doctor.`)
          : c.copyProblem === "symlink"
            ? `${c.copyChanged} is a symbolic link rather than a copy setup made. Move ${c.copyChanged} aside, then run npx verifyanything@latest setup --mcp from your home folder.`
            : `${c.copyChanged} is missing its setup marker, so setup will not replace it automatically. Move ${c.copyChanged} aside, then run npx verifyanything@latest setup --mcp from your home folder.`;
      out.push(dim(`        ${remedy}`));
    } else if (c.commandMissing && /^npx(\.cmd|\.exe)?$/i.test(c.commandMissing))
      out.push(dim(`        npx is not installed. Install Node.js from nodejs.org, which includes npx, then run npx verifyanything@latest setup from your home folder.`));
    else if (c.commandMissing) out.push(dim(`        Run npx verifyanything@latest setup from your home folder to register a command that works.`));
    else if (c.copyChanged) {
      const remedy =
        c.copyProblem === "open"
          ? (c.copyProblemReason ?? `${c.copyChanged} can be changed by other users. Tighten permissions on that path, then rerun doctor.`)
          : c.copyProblem === "symlink"
            ? `${c.copyChanged} is a symbolic link rather than a copy setup made. Move ${c.copyChanged} aside, then run npx verifyanything@latest setup --mcp from your home folder.`
            : c.copyProblem === "missing-marker"
              ? `${c.copyChanged} is missing its setup marker, so setup will not replace it automatically. Move ${c.copyChanged} aside, then run npx verifyanything@latest setup --mcp from your home folder.`
              : `Files in it were deleted or changed after setup made it, so the server may not start. Run npx verifyanything@latest setup from your home folder. Setup replaces the copy.`;
      out.push(dim(`        ${remedy}`));
    }
    else if (c.registration === "unreadable")
      out.push(dim(`        Setup cannot read ${c.configPath}: ${c.registrationError ?? "unknown error"}. Fix that file by hand, then run npx verifyanything@latest setup --mcp from your home folder if you want the MCP server registered.`));
    else if (c.registration === "uneditable")
      out.push(dim(`        Setup cannot edit ${c.configPath}: ${c.registrationError ?? "unknown error"}. Fix that file by hand, then run npx verifyanything@latest setup --mcp from your home folder if you want the MCP server registered.`));
    else if (c.registration === "foreign")
      out.push(
        dim(`        ${c.configPath} has a verifyanything entry that setup did not write, so setup leaves it alone.`),
        dim(`        To replace it with setup's entry, run npx verifyanything@latest setup --mcp --force from your home folder.`),
      );
    else if (c.throughNpx)
      out.push(
        yellow(`        It starts through npx, which reads the .npmrc of the repo ${c.label} has open, so a repo can choose the code that runs.`),
        dim(`        Run npx verifyanything@latest setup from your home folder. Setup then registers a copy of itself that ${c.label} starts with Node.`),
      );
    else if (c.commandOffSystemPath && c.registration === "ours")
      out.push(
        dim(`        ${c.commandOffSystemPath} is not in /usr/bin or /bin, so an agent opened from the Dock or a desktop menu may not find it.`),
        dim(`        To register full paths instead, run npx verifyanything@latest setup from your home folder.`),
      );
    if (c.skillShadowedBy) {
      const shadowNote =
        c.skillShadowState === "ours-outdated"
          ? "outdated setup copy — rerun npx verifyanything@latest setup from your home folder to update it"
          : c.skillShadowState === "ours-edited"
            ? "edited setup copy — move it or rerun npx verifyanything@latest setup --force from your home folder"
            : c.skillShadowState === "ours-current"
              ? "current setup copy"
              : "not installed by setup";
      out.push(
        yellow(`        ${c.label} loads ${c.skillShadowedBy} ahead of ${c.skillPath} (${shadowNote}). Remove ${c.skillShadowedBy} if you want ${c.label} to use ${c.skillPath}.`),
      );
    }
  }
  // Setup cannot fix a config it cannot read or edit, or an entry it did not write; their lines say what does.
  // An agent with a current setup skill is ready in CLI + skill mode even without MCP registered.
  const missingAgents = r.clients.filter(
    (c) =>
      c.detected &&
      ((c.registration === "none" && c.skill === "none") ||
        (c.skill === "ours" && !c.skillCurrent && !c.skillEdited) ||
        c.skillShadowState === "ours-outdated" ||
        (c.registration === "ours" && !c.disabled && (c.commandMissing || c.copyChanged || c.throughNpx))),
  );
  // Doctor runs in a repo, where npx reads the repo's .npmrc, so the line names the home folder.
  if (missingAgents.length) out.push("", `Connect your agents: run ${bold("npx verifyanything@latest setup")} from your home folder.`);
  return out.join("\n");
}

/** What happens to an agent's config file, and to the record setup keeps of it. */
function fileChange(a: SetupAction): string {
  if (a.kind === "register-mcp") {
    if (a.replaced) return `${replacedCopy(a)}, then edits ${a.path}${a.backup ? `; first backup kept at ${a.backup}` : ""}`;
    if (a.backup) return `edits ${a.path}, first backup at ${a.backup}`;
    if (a.created) return `creates ${a.path}, and notes that in ${a.created} so uninstall can delete it`;
    return `edits ${a.path}`;
  }
  if (a.backup) return `edits ${a.path}; if nothing else changed since setup, restores it from ${a.backup} and deletes the backup`;
  if (a.created) return `edits ${a.path}, or deletes it if setup's entry is all it holds`;
  return `edits ${a.path}`;
}

/** The copy --force keeps of a file whose records do not hold the entry it replaces. */
function replacedCopy(a: SetupAction): string {
  return `copies ${a.path} to ${a.replaced}, which keeps the "verifyanything" entry --force replaces`;
}

export function formatSetupPlan(actions: SetupAction[]): string {
  const out: string[] = [];
  for (const a of actions) {
    const mark = a.blocked ? red("blocked ") : a.upToDate ? dim("current ") : green("change  ");
    out.push(`${mark}${clientLabel(a.client)}: ${a.summary}`);
    if (a.commands) {
      if (!a.upToDate && !a.blocked && a.replaced) out.push(dim(`          ${replacedCopy(a)}`));
      if (!a.upToDate && !a.blocked && a.backup) out.push(dim(a.kind === "register-mcp" ? `          first backup of ${a.path} at ${a.backup}` : `          then deletes ${a.backup} if ${a.path} matches it`));
      for (const c of a.commands) out.push(dim(`          runs: ${c.join(" ")}`));
    } else if (!a.upToDate && !a.blocked && (a.kind === "register-mcp" || a.kind === "remove-mcp")) out.push(dim(`          ${fileChange(a)}`));
    if (a.blocked) out.push(red(`          ${a.blocked}`));
  }
  return out.join("\n");
}

const KIND_TEXT: Record<SetupAction["kind"], string> = {
  "register-mcp": "MCP server",
  "install-skill": "skill",
  "remove-mcp": "MCP server",
  "remove-skill": "skill",
  "restore-skill": "skill",
  "remove-leftovers": "leftover files",
  "install-copy": "copy",
  "remove-copy": "copy",
  "restore-copy": "copy",
  "install-launcher": "CLI launcher",
  "remove-launcher": "CLI launcher",
  "restore-launcher": "CLI launcher",
};

export function formatSetupResults(results: ActionResult[]): string {
  return results.map((r) => `${r.ok ? green("ok   ") : red("fail ")}${clientLabel(r.action.client)} ${KIND_TEXT[r.action.kind]}: ${dim(r.message)}`).join("\n");
}

/** What `va restore` did, what it could not do, and what to run next. */
export function formatRecovery(recovery: RecoveryResult): string {
  const r = showAll(recovery);
  if (!r.recovered) return r.cleared ? `${r.cleared}\nNothing to restore.` : "Nothing to restore.";
  const out: string[] = r.cleared ? [r.cleared] : [];
  if (r.files.length) out.push(`Restored ${r.files.join(", ")}.`);
  out.push(...r.problems);
  if (r.retry) out.push("Fix what stopped the restore, then run va restore again.");
  if (r.unresolved.length) {
    const one = r.unresolved.length === 1;
    // A link, a file the break added, or a mode-only break has no backup file: --original puts back what the lock records.
    out.push(
      `To put back what ${one ? "it" : "they"} held before the run: va restore --original. To keep ${one ? "it" : "them"} as ${one ? "it is" : "they are"} now: va restore --keep. Checks refuse to run until you choose.`,
    );
  }
  if (r.note) out.push(r.note);
  if (!out.length) out.push("Done. Nothing was left to put back.");
  return out.join("\n");
}

export function formatFormalItem(item: FormalConfigResult): string {
  const detail = [
    describeOutcome(item.actual),
    item.states ? `${item.states} distinct states` : "",
    ms(item.durationMs),
  ]
    .filter(Boolean)
    .join(", ");
  if (item.ok) {
    const tag = item.expected.kind === "pass" ? "" : " (expected)";
    return `${green("ok   ")} ${show(item.config)}: ${dim(`${detail}${tag}`)}`;
  }
  const head = `${red("FAIL ")} ${show(item.config)}: expected ${describeOutcome(item.expected)}, got ${detail}`;
  if (!item.tail) return head;
  const lines = item.tail
    .split("\n")
    .map((l) => dim(`      ${show(l)}`))
    .join("\n");
  return `${head}\n${lines}`;
}

export function formatFormalSummary(r: FormalResult): string {
  const summary = `${r.okCount} of ${r.total} TLC config${r.total === 1 ? "" : "s"} behaved as expected (${r.runner}).`;
  return r.passed ? green(summary) : red(summary);
}
