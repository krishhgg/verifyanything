import { existsSync, writeFileSync } from "node:fs";
import { loadRegistry } from "./checks.js";
import { join, resolve } from "node:path";
import { maskSecrets } from "./secrets.js";
import { bare, clause, trimEndWhile } from "./text.js";
import { addEntry, checkedOut, checkIds, closedBefore, coveredOf, currentRun, currentRunId, loadRun, newEntryId, readEntries, showsBug, startRun, withStateLock, type Checkout, type Entry, type RunInfo } from "./evidence.js";

export { checkedOut };

export interface ReportOptions {
  runId?: string;
  notVerified?: string[];
  findings?: string[];
  /** Start a fresh run after writing this report. */
  close?: boolean;
  /** Turns an artifact's URL-encoded path, relative to the run directory, into the link to use. Used when publishing. */
  linkFor?: (relPath: string) => string;
}

// Credentials in user text are masked with the rules in secrets.ts, which attach also applies to text artifacts.
export { maskSecrets };

function seconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

// An address stops at whitespace, at characters Markdown parsers disagree on inside autolinks
// (`<>|[]` backtick and backslash), and at an entity like `&lt;`, which an autolink would decode.
const URL_RUN = /https?:\/\/(?:[^\s<>|[\]`\\&]|&(?![a-zA-Z0-9#]+;))+/g;

/**
 * Backslash-escapes what could start inline Markdown or HTML. It also stops bare web addresses from
 * becoming links, since GitHub would read the escapes inside them as part of the address.
 */
function escapeText(s: string): string {
  return s
    .replace(/[\\`*_[\]<>|~&$]/g, "\\$&")
    .replace(/:(?=\/\/)/g, "\\:")
    .replace(/(www)\./gi, "$1\\.");
}

/**
 * Free text (labels, notes, descriptions) as Markdown that renders as exactly that text, on one line.
 * Backslash escapes stop it from opening HTML, links, emphasis, code, entities, math, or table cells,
 * and from starting a heading, list, or quote. Web addresses become `<...>` autolinks, which are literal.
 */
export function mdText(s: string): string {
  const flat = maskSecrets(s).replace(/\s+/g, " ").trim();
  let out = "";
  let at = 0;
  for (const m of flat.matchAll(URL_RUN)) {
    // Trailing punctuation reads as the end of the sentence, not part of the address.
    const url = trimEndWhile(m[0], (c) => ".,:;!?'\"*_~)]".includes(c));
    if (!/^https?:\/\/./.test(url)) continue;
    out += escapeText(flat.slice(at, m.index)) + `<${url}>`;
    at = m.index + url.length;
  }
  out += escapeText(flat.slice(at));
  return out.replace(/^[#+=-]/, "\\$&").replace(/^(\d+)([.)])/, "$1\\$2");
}

/** Link text, alt text, and bold labels: like mdText, with parentheses escaped and no autolinks, since links cannot nest. */
function mdLabel(s: string): string {
  return escapeText(maskSecrets(s).replace(/\s+/g, " ").trim()).replace(/[()]/g, "\\$&");
}

/** A code span: one line, at most 80 characters, backticks shown as quotes. In a table cell, pipes are escaped. */
export function mdCode(s: string, opts: { table?: boolean } = {}): string {
  const chars = [...maskSecrets(s).replace(/\s+/g, " ").trim()];
  const short = chars.length > 80 ? `${chars.slice(0, 77).join("")}...` : chars.join("");
  const body = short.replace(/`/g, "'") || "(empty)";
  if (!opts.table) return "`" + body + "`";
  // A table splits cells before it reads code spans, so a backslash before a pipe cannot sit in one. Escape it as text.
  if (/\\\|/.test(body)) return escapeText(body);
  return "`" + body.replace(/\|/g, "\\|") + "`";
}

/** A relative path as a URL path: each segment percent-encoded, parentheses included. */
export function encodePath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

/** A link destination; angle brackets keep spaces and parentheses inside it. */
function destination(url: string): string {
  const safe = url.replace(/[<>\\\n\r]/g, (c) => encodeURIComponent(c));
  return /[\s()]/.test(safe) ? `<${safe}>` : safe;
}

/** "a", "a and b", "a, b, and c", or the first four and how many more. */
function listOf(items: string[]): string {
  if (items.length > 4) return `${items.slice(0, 4).join(", ")}, and ${items.length - 4} more`;
  if (items.length < 3) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

/**
 * What makes two check results the same check: its registered id, or else its label and its command
 * together. Two commands can share a label, and one command can run under two labels; grouping by either
 * alone would hide one result behind another.
 */
function checkKey(c: { checkId?: string; name: string; command: string }): string {
  return c.checkId !== undefined ? `id ${c.checkId}` : `run ${JSON.stringify([c.name, c.command])}`;
}

/** The code a report vouches for: a commit and branch, and the uncommitted changes on top of them. */
export type ReportSubject = Checkout;

/**
 * The code a run's report vouches for. The open run's report names the code checked out now, which is what
 * the PR shows. A closed run's report keeps naming the code checked out when it was closed, which its
 * close-time report named. A run closed before runs kept that falls back to where it started.
 */
export function reportSubject(repo: string, run: RunInfo, entries: Entry[] = readEntries(run)): ReportSubject {
  if (run.runId === currentRunId(repo)) return { ...checkedOut(repo), covered: coveredOf(repo, checkIds(entries)) };
  if (run.closed) {
    const { at: _at, ...code } = run.closed;
    return code;
  }
  return { head: run.head, branch: run.branch, dirtyFiles: run.dirtyFiles, ...(run.changes ? { changes: run.changes } : {}) };
}

type Code = { head?: string; dirty?: number; changes?: string; checkId?: string; covered?: string };

/**
 * Where a result was recorded, against the code the report names. here: on that code. uncommitted: on
 * that commit with the same uncommitted changes as now. changed: on that commit, but the uncommitted
 * files changed after it. elsewhere: on another commit. unborn: recorded on uncommitted files before the
 * repository's first commit, when the report names a commit. A result with no commit, reported with none,
 * compares its uncommitted files the same way. A result that names no code at all (recorded outside git)
 * counts as here.
 */
function placeOf(e: Code, subject: ReportSubject): "here" | "uncommitted" | "changed" | "elsewhere" | "unborn" {
  // A registered check's covered files decide, as they do for va checks and va affected: writing AGENTS.md
  // after a proof leaves the proof on this code.
  const coveredNow = e.checkId !== undefined ? subject.covered?.[e.checkId] : undefined;
  if (e.covered !== undefined && coveredNow !== undefined) {
    if (coveredNow === e.covered) return e.dirty && subject.dirtyFiles && e.head === subject.head ? "uncommitted" : "here";
    // The covered files changed on this commit, even where the count of uncommitted files did not (.verify/PROMISES.md).
    if (e.head === subject.head) return "changed";
  }
  if (!e.head && subject.head) return e.dirty || e.changes ? "unborn" : "here";
  if (e.head !== subject.head) return "elsewhere";
  if (!e.dirty) return subject.dirtyFiles ? "changed" : "here";
  if (!subject.dirtyFiles) return "changed";
  // A result saved before entries kept a fingerprint cannot be compared, so it is taken as recorded on these changes.
  const same = e.changes === undefined || subject.changes === undefined || e.changes === subject.changes;
  // With no commit yet, every file is uncommitted: the same files are this code.
  if (!subject.head) return same ? "here" : "changed";
  return same ? "uncommitted" : "changed";
}

/** Whether a result was recorded on exactly the code the report names. */
const onThisCode = (e: Code, subject: ReportSubject): boolean => ["here", "uncommitted"].includes(placeOf(e, subject));

/** Two results recorded on the same code. */
const codeKey = (e: Code): string => `${e.head ?? ""} ${e.dirty ? (e.changes ?? "uncommitted") : "clean"}`;

/** For each key, in the order keys first appear, the latest entry recorded on the reported code, or else the latest. */
function shownPerKey<E extends Code>(list: E[], keyOf: (e: E) => string, subject: ReportSubject): { shown: E; all: E[] }[] {
  const groups = new Map<string, E[]>();
  for (const e of list) groups.set(keyOf(e), [...(groups.get(keyOf(e)) ?? []), e]);
  return [...groups.values()].map((all) => ({ shown: [...all].reverse().find((e) => onThisCode(e, subject)) ?? all.at(-1)!, all }));
}

/**
 * The header lines that name results not recorded on the code the header names: results from another
 * commit, grouped by commit; results recorded with uncommitted changes; and results recorded before the
 * uncommitted files changed. Pass the results the report shows. Empty when every one is from the clean commit.
 */
function elsewhere(subject: ReportSubject, marks: (Code & { name: string })[]): string[] {
  // Grouped by commit, and by whether the tree had uncommitted changes on top of it.
  const byCommit = new Map<string, { head: string; dirty: boolean; names: string[] }>();
  const dirtyHere: string[] = [];
  const changed: string[] = [];
  const unborn: string[] = [];
  for (const r of marks) {
    const place = placeOf(r, subject);
    if (place === "uncommitted") dirtyHere.push(r.name);
    else if (place === "changed") changed.push(r.name);
    else if (place === "unborn") unborn.push(r.name);
    else if (place === "elsewhere") {
      const key = `${r.head} ${Boolean(r.dirty)}`;
      const group = byCommit.get(key) ?? { head: r.head!, dirty: Boolean(r.dirty), names: [] };
      group.names.push(r.name);
      byCommit.set(key, group);
    }
  }
  const lines: string[] = [];
  if (byCommit.size) {
    const commits = new Set([...byCommit.values()].map((g) => g.head)).size;
    const groups = [...byCommit.values()].map((g) => `${listOf(g.names)} on ${mdCode(g.head.slice(0, 10))}${g.dirty ? " with uncommitted changes" : ""}`);
    lines.push(`Recorded on ${commits === 1 ? "another commit" : "other commits"}: ${groups.join("; ")}.`);
  }
  if (unborn.length) lines.push(`Recorded before this repository's first commit: ${listOf(unborn)}. Rerun them on this commit.`);
  if (dirtyHere.length) lines.push(`Recorded with uncommitted changes on top of this commit: ${listOf(dirtyHere)}.`);
  if (changed.length) lines.push(`Uncommitted files changed after these ran: ${listOf(changed)}. Rerun them on this code.`);
  return lines;
}

/**
 * The report for a run. The header names `subject`, the code the report vouches for (by default where the
 * run started), and every result that was not recorded on that commit as committed.
 */
export function renderReport(run: RunInfo, entries: Entry[], linkFor: (p: string) => string = (p) => p, subject: ReportSubject = run): string {
  const out: string[] = ["## Verification", ""];
  // A branch with no commit is a repository whose first commit is still to come.
  const where = [
    subject.head ? `Commit ${mdCode(subject.head.slice(0, 10))}` : subject.branch ? "No commits yet" : "Not a git checkout",
    subject.branch ? ` on ${mdCode(subject.branch)}` : "",
    subject.dirtyFiles ? `, ${subject.dirtyFiles} uncommitted file${subject.dirtyFiles === 1 ? "" : "s"}` : "",
    `. Run ${mdCode(run.runId)}.`,
  ].join("");

  const checks = entries.filter((e): e is Extract<Entry, { type: "check" }> => e.type === "check");
  const canFail = entries.filter((e): e is Extract<Entry, { type: "can-fail" }> => e.type === "can-fail");
  // One row per check, and one line per check and break: the latest recorded on this code, or else the
  // latest, which the header then names. Earlier attempts are superseded.
  const rows = shownPerKey(checks, checkKey, subject);
  const proofs = shownPerKey(canFail, (c) => JSON.stringify([checkKey(c), c.breakDescription, c.brokenFiles]), subject).map((p) => p.shown);
  const det = entries.filter((e): e is Extract<Entry, { type: "determinism" }> => e.type === "determinism");
  const artifacts = entries.filter((e): e is Extract<Entry, { type: "artifact" }> => e.type === "artifact");
  out.push(
    where,
    ...elsewhere(subject, [
      ...rows.map(({ shown: e }) => ({ ...e, name: mdCode(e.checkId ?? e.name) })),
      ...proofs.map((e) => ({ ...e, name: `${mdCode(e.checkId ?? e.name)} fail-first` })),
      ...det.map((e) => ({ ...e, name: `${mdCode(e.name)} repeat runs` })),
      ...artifacts.map((e) => ({ ...e, name: mdLabel(e.label) || "(no label)" })),
    ]),
    "",
  );
  // A note recorded twice with the same text is listed once.
  const seenNotes = new Set<string>();
  const notes = entries.filter((e): e is Extract<Entry, { type: "note" }> => {
    if (e.type !== "note") return false;
    const key = `${e.kind} ${sameText(e.text)}`;
    if (seenNotes.has(key)) return false;
    seenNotes.add(key);
    return true;
  });

  if (rows.length) {
    out.push("| Check | Result | Time |", "| --- | --- | --- |");
    for (const { shown: c, all } of rows) {
      const command = mdCode(c.command, { table: true });
      const label = c.checkId ? `${mdText(c.checkId)}: ${command}` : c.name !== c.command ? `${mdText(c.name)}: ${command}` : command;
      const failed = c.result.timedOut ? "**timed out**" : c.result.spawnError ? "**could not start**" : `**FAIL** (exit ${c.result.exitCode ?? c.result.signal})`;
      const status =
        c.reproduces && c.result.passed
          ? "pass, **the bug looks fixed**: clear `reproduces` and re-prove it"
          : showsBug(c)
            ? "reproduces the bug"
            : c.result.passed
              ? "pass"
              : c.notReproduced
                ? `${failed}, not the bug: ${mdText(c.notReproduced)}`
                : failed;
      // Runs on the same code as the one shown; runs on other code are not attempts at this result.
      const runs = all.filter((a) => codeKey(a) === codeKey(c)).length;
      const tries = runs > 1 ? ` (${runs} runs, latest shown)` : "";
      out.push(`| ${label} | ${status}${tries} | ${seconds(c.result.durationMs)} |`);
    }
    out.push("");
  }

  // A repro check that failed in this run, or was proven with a fix, is a bug shown, not a failure.
  const reproduced = new Map<string, string>();
  for (const c of proofs) {
    if (c.verdict !== "reproduces") continue;
    const proof = onThisCode(c, subject) ? "Fails on this code and passes when" : "Failed on other code and passed when";
    reproduced.set(c.checkId ?? c.name, `${mdText(bare(c.reproduces ?? ""))}. ${proof} ${mdText(clause(c.breakDescription))}.`);
  }
  for (const { shown: c } of rows) {
    const who = c.checkId ?? c.name;
    if (showsBug(c) && !reproduced.has(who)) reproduced.set(who, `${mdText(bare(c.reproduces ?? ""))}. ${onThisCode(c, subject) ? "Fails on this code" : "Failed on other code"}.`);
  }
  if (reproduced.size) {
    out.push("### Reproduced bugs", "");
    for (const [who, text] of reproduced) out.push(`- ${mdCode(who)}: ${text}`);
    out.push("");
  }

  const seen = proofs.filter((c) => c.verdict !== "reproduces");
  if (seen.length) {
    out.push("### Seen failing first", "");
    for (const c of seen) {
      const who = mdCode(c.checkId ?? c.name);
      const what = mdText(clause(c.breakDescription));
      // The code the proof's unbroken side ran on: this code, or another commit or other uncommitted changes.
      const here = onThisCode(c, subject) ? "this code" : "the code it ran on";
      const files = c.brokenFiles.length ? ` (${c.brokenFiles.slice(0, 4).map((f) => mdCode(f)).join(", ")}${c.brokenFiles.length > 4 ? ", ..." : ""})` : "";
      switch (c.verdict) {
        case "can-fail":
          if (c.crash) out.push(`- ${who} fails when ${what}${files}, **but only because the code stopped loading**: ${mdCode(c.crash)}.`);
          else if (onThisCode(c, subject)) out.push(`- ${who} passes on this code and fails when ${what}${files}${c.times ? `, on all ${c.times} runs` : ""}.`);
          else out.push(`- ${who} fails when ${what}${files}, but that proof ran on other code. Prove it again on this code.`);
          break;
        case "wrong-reason": {
          // A repro check is judged with the sides swapped: the run that had to fail is the one on the current code, and the fix passed.
          const reason = c.expect && !c.crash?.startsWith("timed out") ? `the output does not match ${mdCode(c.expect)}` : `the ${c.reproduces ? "run" : "broken run"} stopped early: ${mdCode(c.crash ?? "")}`;
          if (c.reproduces) out.push(`- **${who} failed for another reason on ${here}**: ${reason}. It passed when ${what}${files}.`);
          else out.push(`- **${who} failed for another reason** when ${what}${files}: ${reason}.`);
          break;
        }
        case "does-not-reproduce":
          out.push(`- **${who} passes on ${here}**, so it does not reproduce: ${mdText(bare(c.reproduces ?? ""))}.`);
          break;
        case "fix-fails":
          out.push(`- **${who} still fails with the fix** (${what}).`);
          break;
        case "flaky":
          // A repro check's rerun passed where the run on the current code had failed; a regular check's failed.
          if (c.rerun) out.push(`- **${who} depends on state an earlier run left behind.** It ${c.reproduces ? "passed" : "failed"} when ${what}, and again on the restored code.`);
          else out.push(`- **${who} is flaky.** Unbroken it passed ${c.cleanPasses} of ${c.times} runs, broken ${c.brokenPasses} of ${c.times}.`);
          break;
        case "never-fails":
          out.push(`- **${who} did not fail** when ${what}${files}. It does not detect that break.`);
          break;
        case "baseline-fails":
          out.push(`- **${who} fails on the unbroken code**, so the fail-first run proves nothing yet.`);
          break;
        case "inverted":
          if (c.reproduces) out.push(`- **${who} passes on ${here} and fails when ${what}${files}.** The check or the fix is backwards.`);
          else out.push(`- **${who} fails on ${here} and passes when broken.** The check or the break is backwards.`);
          break;
        default:
          out.push(`- ${who} could not run.`);
      }
    }
    out.push("");
  }

  if (det.length) {
    out.push("### Repeatable", "");
    for (const d of det) {
      const cmds = d.commands.map((c) => mdCode(c)).join(" and ");
      if (d.verdict === "deterministic") out.push(`- ${cmds}: ${mdText(d.reason)}`);
      else if (d.verdict === "nondeterministic" && d.divergence) {
        const v = d.divergence;
        out.push(`- **${cmds} is not deterministic.** ${mdText(v.a)} printed ${mdCode(v.aText)} where ${mdText(v.b)} printed ${mdCode(v.bText)} (compared line ${v.line}).`);
      } else out.push(`- ${cmds}: inconclusive. ${mdText(d.reason)}`);
    }
    out.push("");
  }

  if (artifacts.length) {
    out.push("### Evidence", "");
    for (const a of artifacts) {
      const label = mdLabel(a.label) || "(no label)";
      const meta = [a.feature ? `feature ${mdCode(a.feature)}` : "", a.proves ? mdText(a.proves) : ""].filter(Boolean).join(". ");
      const link = destination(linkFor(encodePath(a.path)));
      if (a.kind === "image") {
        out.push(`**${label}**${meta ? `. ${meta}` : ""}`, "", `![${label}](${link})`, "");
      } else if (a.kind === "video") {
        out.push(`Video: [${label}](${link})${meta ? `. ${meta}` : ""}`, "");
      } else {
        out.push(`File: [${label}](${link})${meta ? `. ${meta}` : ""}`, "");
      }
    }
    out.push("");
  }

  const findings = notes.filter((n) => n.kind === "finding");
  if (findings.length) {
    out.push("### Findings", "");
    for (const f of findings) out.push(`- ${mdText(f.text)}`);
    out.push("");
  }
  const other = notes.filter((n) => n.kind === "note");
  if (other.length) {
    out.push("### Notes", "");
    for (const n of other) out.push(`- ${mdText(n.text)}`);
    out.push("");
  }

  out.push("### Not verified", "");
  const nv = notes.filter((n) => n.kind === "not-verified");
  if (nv.length) for (const n of nv) out.push(`- ${mdText(n.text)}`);
  else out.push("- Nothing recorded. Before merging, list what this run did not cover.");
  out.push("");
  return out.join("\n");
}

/**
 * The entries a report shows: all but artifacts whose file was deleted from the run, which nothing could
 * link to. A check result goes by the check's registration now: once reproduces is cleared because the bug
 * was fixed, its earlier results read as an ordinary check's, not as a bug still to clear.
 */
export function presentEntries(run: RunInfo, entries: Entry[]): Entry[] {
  let reproducing: Map<string, boolean> | undefined;
  try {
    reproducing = new Map(loadRegistry(run.repo).checks.map((c) => [c.id, Boolean(c.reproduces)]));
  } catch {
    reproducing = undefined; // A registry that cannot be read changes nothing here; va checks says what is wrong with it.
  }
  return entries.flatMap((e): Entry[] => {
    if (e.type === "artifact" && !existsSync(join(run.dir, e.path))) return [];
    if (e.type === "check" && e.reproduces && e.checkId !== undefined && reproducing?.get(e.checkId) === false) {
      const { reproduces: _r, notReproduced: _n, ...plain } = e;
      return [plain];
    }
    return [e];
  });
}

export interface BuiltReport {
  markdown: string;
  path: string;
  run: RunInfo;
  entries: number;
  /** The run that close started. Undefined without close, or when the reported run was already closed. */
  next?: string;
  /** The current run, when it is still empty and this report is of the run the last close closed. */
  emptyCurrent?: string;
}

/** What close did, or which run the report is of when that is not the current one, in one line for people and agents. */
export function closeLine(r: BuiltReport, close: boolean | undefined): string {
  if (r.emptyCurrent) {
    return `Run ${r.emptyCurrent} has no evidence yet, so this is the report of run ${r.run.runId}, which the last close closed, and publishing publishes it. New evidence goes to run ${r.emptyCurrent}.`;
  }
  if (!close) return "";
  return r.next
    ? `Closed run ${r.run.runId}. New evidence goes to run ${r.next}. Until it has some, publishing publishes run ${r.run.runId}.`
    : `Run ${r.run.runId} was already closed, so no run was started.`;
}

export function buildReport(repoInput: string, opts: ReportOptions = {}): BuiltReport {
  const repo = resolve(repoInput);
  // The notes, the report, and the close happen under the state lock, so an entry recorded meanwhile goes
  // either into this report or into the next run, never into this run after its report.
  return withStateLock(repo, () => writeReport(repo, opts));
}

/** The same note text, as the report shows it: one line, whitespace collapsed. */
const sameText = (s: string): string => s.replace(/\s+/g, " ").trim();

function writeReport(repo: string, opts: ReportOptions): BuiltReport {
  // Right after a close the current run is empty, and a report with no run id is of the run that close
  // closed: a gap added now belongs with its results, and a second close must not close an empty run.
  const current = opts.runId ? undefined : currentRun(repo);
  const before = closedBefore(repo, current);
  const run = opts.runId ? loadRun(repo, opts.runId) : (before ?? current);
  if (!run) throw new Error(`No run "${opts.runId}".`);
  // Asking for the same report again must not list a gap or a finding twice.
  const noted = new Set(readEntries(run).flatMap((e) => (e.type === "note" ? [`${e.kind} ${sameText(e.text)}`] : [])));
  const note = (kind: "not-verified" | "finding", text: string): void => {
    if (noted.has(`${kind} ${sameText(text)}`)) return;
    noted.add(`${kind} ${sameText(text)}`);
    addEntry(run, { type: "note", id: newEntryId(), at: new Date().toISOString(), kind, text });
  };
  for (const text of opts.notVerified ?? []) note("not-verified", text);
  for (const text of opts.findings ?? []) note("finding", text);
  const entries = presentEntries(run, readEntries(run));
  const subject = reportSubject(repo, run, entries);
  const markdown = renderReport(run, entries, opts.linkFor, subject);
  const path = join(run.dir, "REPORT.md");
  writeFileSync(path, markdown);
  // Close closes the run it reports, keeping the code this report named. An older run is closed already,
  // and the current one stays open.
  const next = opts.close && run.runId === currentRunId(repo) ? startRun(repo, { closedAs: subject, reported: true }).runId : undefined;
  return { markdown, path, run, entries: entries.length, ...(next ? { next } : {}), ...(before ? { emptyCurrent: current!.runId } : {}) };
}
