import { basename, resolve } from "node:path";
import { assertNoBreakOnDisk } from "./canFail.js";
import { loadRegistry } from "./checks.js";
import { CHECKS_REGISTRY, collectDiffChecks, isTestOrCheckFile } from "./diffChecks.js";
import { TOOL_DIRS } from "./files.js";
import { matchesAny } from "./glob.js";
import { maskSecrets } from "./secrets.js";
import { bare, clause, trimEndWhile } from "./text.js";
import { addEntry, assertNoteText, checkedOut, checkIds, checkShapes, closedBefore, currentRun, currentRunId, loadRun, newEntryId, noRun, readEntries, runFile, showsBug, startRun, withStateLock, writeRunFile, type CanFailEntry, type Checkout, type Entry, type RunInfo } from "./evidence.js";
import { filesKey, isCurrent, standing, type Recorded, type Standing } from "./freshness.js";

export { checkedOut, collectDiffChecks, isTestOrCheckFile };

export interface ReportOptions {
  runId?: string;
  /** Git ref to compare test and check files against. Defaults to the repo's default base branch. */
  base?: string;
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

/**
 * Two differing lines as code spans that show where they differ. A line too long for one span is cut to
 * the same window in both, starting a little before the first differing character, so the two spans never
 * read the same. Also the 1-based column of that character, when a line was cut here or by the run.
 */
function differingSpans(rawA: string, rawB: string, column: number | undefined): { a: string; b: string; column?: number } {
  // Credentials are masked in the whole lines before the window is cut: a window that starts inside one
  // would leave out the name that marks it. The column counts in the line as printed.
  // Space at the end shows nothing, so it is dropped before measuring: it can neither make a line too long nor differ.
  const ca = [...maskSecrets(rawA).replace(/\s+/g, " ").trimEnd()];
  const cb = [...maskSecrets(rawB).replace(/\s+/g, " ").trimEnd()];
  const raw = [[...rawA], [...rawB]] as const;
  let r = 0;
  while (r < raw[0].length && r < raw[1].length && raw[0][r] === raw[1][r]) r++;
  // When masking hides the difference, the column is all that says where it is.
  const hidden = ca.join("") === cb.join("");
  // A line fits as mdCode measures it, without the one space it trims from the start.
  const fits = (c: string[]): boolean => c.length - (c[0] === " " ? 1 : 0) <= 80;
  if (fits(ca) && fits(cb)) return { a: mdCode(rawA), b: mdCode(rawB), ...(column || hidden ? { column: column ?? r + 1 } : {}) };
  let i = 0;
  while (i < ca.length && i < cb.length && ca[i] === cb[i]) i++;
  const start = Math.max(0, i - 30);
  // At most 80 characters with the dots, so mdCode keeps the whole window.
  const cut = (c: string[]): string => {
    const head = start > 0 ? "..." : "";
    const room = 80 - head.length - (c.length > start + 80 - head.length ? 3 : 0);
    return `${head}${c.slice(start, start + room).join("")}${c.length > start + room ? "..." : ""}`;
  };
  return { a: mdCode(cut(ca)), b: mdCode(cut(cb)), column: column ?? r + 1 };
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
 * What makes two check results the same check: its registered id and the command it ran, or else its label
 * and its command. Two commands can share a label or an id, as when a check is registered again with
 * another command, and one command can run under two labels; grouping by any one alone would hide one
 * result behind another.
 */
function checkKey(c: { checkId?: string; name: string; command: string }): string {
  return c.checkId !== undefined ? `id ${JSON.stringify([c.checkId, c.command])}` : `run ${JSON.stringify([c.name, c.command])}`;
}

/** The code a report vouches for: a commit and branch, and the uncommitted changes on top of them. */
export type ReportSubject = Checkout;

const MAX_DIFF_CHECK_LINES = 20;

/**
 * Formats a repo-relative path as a Markdown code span. Masks secrets on the raw path FIRST (so control
 * characters like tabs still preserve word boundaries for token detectors), then escapes backslashes,
 * undecodable raw bytes (lone surrogates U+DC80..U+DCFF from decodeName), and ASCII control characters
 * as \xNN so distinct raw-byte and literal filenames never collapse in Markdown.
 */
function mdPath(path: string): string {
  const masked = maskSecrets(path);
  let out = "";
  for (const ch of masked) {
    const code = ch.charCodeAt(0);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch.length === 1 && code >= 0xdc80 && code <= 0xdcff) {
      out += `\\x${(code - 0xdc00).toString(16).padStart(2, "0")}`;
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += ch;
    }
  }
  return mdCode(out);
}

/** Shell syntax that makes a command ambiguous for direct file attribution. */
const SHELL_SYNTAX = /[;&|<>#`$()\\\n\r]/;
/** Script interpreters whose first positional argument is unambiguously the script being executed. */
const SCRIPT_INTERPRETERS = new Set(["sh", "bash", "zsh", "node", "python", "python3", "ruby", "perl", "tsx"]);
/** Flags of `va formal` that take a following argument value (--repo redirects to another repo and is rejected). */
const FORMAL_VALUE_FLAGS = new Set(["--runner", "--workers", "--timeout"]);
/** Boolean flags of `va formal`. Help and unknown flags disqualify direct attribution. */
const FORMAL_BOOL_FLAGS = new Set(["--no-download", "--json"]);
/** Directories `va formal` skips when walking a directory target (matches formal.ts). */
const FORMAL_SKIP_DIRS = new Set([".git", ...TOOL_DIRS]);

/**
 * Splits a shell-metacharacter-free command into argv tokens, properly concatenating adjacent quoted and
 * unquoted fragments into one token (so `'test/a.test.js'.real.js` stays one argument) and rejecting unclosed quotes.
 */
function simpleTokens(command: string): string[] | undefined {
  if (SHELL_SYNTAX.test(command)) return undefined;
  const out: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && /\s/.test(command[i]!)) i++;
    if (i >= command.length) break;
    let tok = "";
    let hasPart = false;
    while (i < command.length && !/\s/.test(command[i]!)) {
      const ch = command[i]!;
      if (ch === "'" || ch === '"') {
        const end = command.indexOf(ch, i + 1);
        if (end === -1) return undefined; // Unclosed quote.
        tok += command.slice(i + 1, end);
        hasPart = true;
        i = end + 1;
      } else {
        tok += ch;
        hasPart = true;
        i++;
      }
    }
    if (hasPart) out.push(tok);
  }
  return out.length ? out : undefined;
}

const normRel = (tok: string): string => tok.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");

/** Whether two cover lists match as sets of globs. */
function sameCovers(a: string[] | undefined, b: string[] | undefined): boolean {
  const sa = [...new Set(a ?? [])].sort();
  const sb = [...new Set(b ?? [])].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

/**
 * When `file` is an untracked output that a command in this run wrote and `freshness.ts` excludes it from
 * `counted()` (because the check's covers do not name it), require proof-time and current untracked blob
 * states to match (including rejecting a deleted output whose proof recorded a blob). Covered outputs are
 * already hashed by `standing()` whether untracked or staged, so staging an unchanged covered file keeps credit.
 */
function proofMatchesFileState(proof: CanFailEntry, file: string, subject: ReportSubject): boolean {
  if (!subject.outputs?.includes(file)) return true;
  const shapeCovers = proof.checkId !== undefined ? (subject.checks?.[proof.checkId]?.covers ?? []) : [];
  const covers = proof.covers?.length ? [...new Set([...shapeCovers, ...proof.covers])] : shapeCovers;
  if (covers.length) {
    try {
      if (matchesAny(file, covers)) return true;
    } catch {
      // Malformed glob matches nothing.
    }
  }
  const nowBlob = subject.untrackedBlobs?.[file];
  const proofBlob = proof.untrackedBlobs?.[file];
  if (nowBlob === undefined && proofBlob === undefined) return true;
  return nowBlob !== undefined && proofBlob === nowBlob;
}

/**
 * Whether a proof matches all substantive registry fields of the check as currently defined
 * (covers, lane, bounds, and effective timeout; command/expect/reproduces are already enforced by `standing`).
 * Legacy proofs missing proof-time lane or timeoutSeconds do not receive registry credit.
 */
function matchesRegistryShape(proof: CanFailEntry, shape: ReportSubject["checks"] extends Record<string, infer V> | undefined ? V | undefined : never): boolean {
  if (!shape) return false;
  if (!sameCovers(proof.covers, shape.covers)) return false;
  if (!shape.lane || proof.lane !== shape.lane) return false;
  if ((proof.bounds || null) !== (shape.bounds || null)) return false;
  const effectiveTimeout = shape.timeoutSeconds ?? 600;
  if (proof.timeoutSeconds === undefined || proof.timeoutSeconds > effectiveTimeout) return false;
  return true;
}

/**
 * Whether a proof's check directly covered or unambiguously targeted `file` WHEN THE PROOF RAN.
 * Uses only proof-time `covers` (never post-proof edits to checks.json) and strict single-command selectors
 * (explicit-path direct script execution or `va formal <path>` matching formal.ts discovery rules), so
 * `--exclude`, comments, arbitrary scripts, adjacent quote fragments, PATH-resolved bare names, skipped
 * tool directories, standalone `.tla` proof modules, or post-proof metadata edits never grant direct attribution.
 */
function proofTargetsFile(proof: CanFailEntry, file: string): boolean {
  if (proof.covers?.length) {
    try {
      if (matchesAny(file, proof.covers)) return true;
    } catch {
      // Malformed glob matches nothing.
    }
  }
  const tokens = simpleTokens(proof.command);
  if (!tokens) return false;
  // Direct executable with an explicit path (not a bare PATH lookup like `verify.sh`), e.g. `./verify.sh`.
  if (tokens[0]!.includes("/") && normRel(tokens[0]!) === file) return true;
  const exe = basename(tokens[0]!);
  // Direct script interpreter + script path with no flags in between, e.g. `node test/leap.test.js`
  if (SCRIPT_INTERPRETERS.has(exe) && tokens[1] && !tokens[1].startsWith("-") && normRel(tokens[1]) === file) {
    return true;
  }
  // `va [global flags] formal [known flags] <path>...` or `node <copy>/dist/cli.js [global flags] formal ...`
  // discovers lowercase `.cfg` files only, skipping .git and TOOL_DIRS.
  const isVaExe = exe === "va" || exe === "va.cmd";
  const isNodeVa = (exe === "node" || exe === "node.exe") && Boolean(tokens[1] && /(?:^|[\\/])dist[\\/]cli\.js$/.test(tokens[1]));
  if ((isVaExe || isNodeVa) && file.endsWith(".cfg")) {
    let idx = isNodeVa ? 2 : 1;
    // Allow global `--json` before `formal`, but reject `--repo` / `--help` / unknown flags.
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      if (tokens[idx] === "--json") {
        idx++;
        continue;
      }
      return false;
    }
    if (tokens[idx] === "formal") {
      const paths: string[] = [];
      for (let i = idx + 1; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (t === "--") {
          paths.push(...tokens.slice(i + 1));
          break;
        }
        if (FORMAL_VALUE_FLAGS.has(t)) {
          i++;
          continue;
        }
        const eq = t.indexOf("=");
        if (eq > 0 && FORMAL_VALUE_FLAGS.has(t.slice(0, eq))) continue;
        if (FORMAL_BOOL_FLAGS.has(t)) continue;
        if (t.startsWith("-")) return false; // Unknown flag, --help, or --repo redirect: do not attribute to this repo.
        paths.push(t);
      }
      const targets = paths.length ? paths : ["specs"];
      for (const raw of targets) {
        const p = normRel(raw);
        if (p.split("/").includes("..")) continue;
        if (p === "" || p === ".") {
          const subDirs = file.split("/").slice(0, -1);
          if (!subDirs.some((d) => FORMAL_SKIP_DIRS.has(d))) return true;
          continue;
        }
        if (file === p) return true;
        if (file.startsWith(`${p}/`)) {
          const subDirs = file.slice(p.length + 1).split("/").slice(0, -1);
          if (!subDirs.some((d) => FORMAL_SKIP_DIRS.has(d))) return true;
        }
      }
    }
  }
  return false;
}

/**
 * The code a run's report vouches for. The open run's report names the code checked out now, which is what
 * the PR shows. A closed run's report keeps naming the code checked out when it was closed, which its
 * close-time report named. A run closed before runs kept that falls back to where it started.
 */
export function reportSubject(repo: string, run: RunInfo, entries: Entry[] = readEntries(run), base?: string): ReportSubject {
  // The untracked files the run's commands wrote: results are judged without them (see freshness.ts).
  const wrote = [...new Set(entries.flatMap((e) => (e.type !== "note" && e.wrote ? e.wrote : [])))].sort();
  const outputs = wrote.length ? { outputs: wrote } : {};
  const explicitBase = base?.trim() ? base.trim() : undefined;
  if (run.runId === currentRunId(repo)) {
    const diffChecks = collectDiffChecks(repo, explicitBase);
    return { ...checkedOut(repo), checks: checkShapes(repo, checkIds(entries)), ...outputs, ...(diffChecks ? { diffChecks } : {}) };
  }
  if (run.closed) {
    if (explicitBase && explicitBase !== run.closed.diffChecks?.base) {
      const frozen = run.closed.diffChecks?.base ? ` (compared against ${run.closed.diffChecks.base})` : "";
      throw new Error(`Run ${run.runId} is already closed${frozen}, so --base "${explicitBase}" cannot be applied to it. Omit --base to use the closed run's report, or start a new run.`);
    }
    const { at: _at, ...code } = run.closed;
    return { ...code, ...outputs };
  }
  if (explicitBase) {
    throw new Error(`Run ${run.runId} is not the current run, so --base "${explicitBase}" cannot be applied to it.`);
  }
  return { head: run.head, branch: run.branch, dirtyFiles: run.dirtyFiles, ...(run.changes ? { changes: run.changes } : {}) };
}

/** Whether a result was recorded on exactly the code the report names, by the rule in freshness.ts. */
const onThisCode = (e: Recorded, subject: ReportSubject): boolean => isCurrent(standing(e, subject));

/** For each key, in the order keys first appear, the latest entry still current on the reported code, or else the latest. */
function shownPerKey<E extends Recorded>(list: E[], keyOf: (e: E) => string, subject: ReportSubject): { shown: E; all: E[] }[] {
  const groups = new Map<string, E[]>();
  for (const e of list) groups.set(keyOf(e), [...(groups.get(keyOf(e)) ?? []), e]);
  return [...groups.values()].map((all) => ({ shown: [...all].reverse().find((e) => onThisCode(e, subject)) ?? all.at(-1)!, all }));
}

/**
 * The header lines that name results not recorded on the code the header names: results from another
 * commit, grouped by commit; results recorded with uncommitted changes; and results recorded before the
 * uncommitted files changed. Pass the results the report shows. Empty when every one is from the clean commit.
 */
function elsewhere(subject: ReportSubject, marks: (Recorded & { name: string; place?: Standing })[]): string[] {
  // Grouped by commit, and by whether the tree had uncommitted changes on top of it.
  const byCommit = new Map<string, { head: string; dirty: boolean; names: string[] }>();
  const at: Record<Exclude<Standing, "here" | "elsewhere">, string[]> = { uncommitted: [], changed: [], unborn: [], redefined: [] };
  for (const r of marks) {
    const place = r.place ?? standing(r, subject);
    if (place === "here") continue;
    if (place !== "elsewhere") at[place].push(r.name);
    else {
      const key = `${r.head} ${Boolean(r.dirty)}`;
      const group = byCommit.get(key) ?? { head: r.head!, dirty: Boolean(r.dirty), names: [] };
      group.names.push(r.name);
      byCommit.set(key, group);
    }
  }
  const lines: string[] = [];
  if (at.redefined.length) lines.push(`Recorded for the check before its command or expect changed: ${listOf(at.redefined)}. They do not count for the check as registered now.`);
  if (byCommit.size) {
    const commits = new Set([...byCommit.values()].map((g) => g.head)).size;
    const groups = [...byCommit.values()].map((g) => `${listOf(g.names)} on ${mdCode(g.head.slice(0, 10))}${g.dirty ? " with uncommitted changes" : ""}`);
    lines.push(`Recorded on ${commits === 1 ? "another commit" : "other commits"}: ${groups.join("; ")}.`);
  }
  if (at.unborn.length) lines.push(`Recorded before this repository's first commit: ${listOf(at.unborn)}. Rerun them on this commit.`);
  if (at.uncommitted.length) lines.push(`Recorded with uncommitted changes on top of this commit: ${listOf(at.uncommitted)}.`);
  if (at.changed.length) lines.push(`Uncommitted files changed after these ran: ${listOf(at.changed)}. Rerun them on this code.`);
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
    subject.unreadable
      ? ` ${subject.unreadable} uncommitted submodule${subject.unreadable === 1 ? " has a name" : "s have names"} that ${subject.unreadable === 1 ? "is" : "are"} not UTF-8, so va cannot see ${subject.unreadable === 1 ? "its" : "their"} changes and counts no result as recorded on this code. Rename or commit ${subject.unreadable === 1 ? "it" : "them"}, then rerun.`
      : "",
  ].join("");

  const checks = entries.filter((e): e is Extract<Entry, { type: "check" }> => e.type === "check");
  const canFail = entries.filter((e): e is Extract<Entry, { type: "can-fail" }> => e.type === "can-fail");
  // One row per check, and one line per check and break: the latest recorded on this code (with matching
  // targeted untracked outputs), or else the latest, which the header then names. Earlier attempts are superseded.
  const targetedMatchCache = new Map<CanFailEntry, boolean>();
  const targetedOutputsMatch = (p: CanFailEntry): boolean => {
    const cached = targetedMatchCache.get(p);
    if (cached !== undefined) return cached;
    const ok = !(subject.outputs ?? []).some((outPath) => proofTargetsFile(p, outPath) && !proofMatchesFileState(p, outPath, subject));
    targetedMatchCache.set(p, ok);
    return ok;
  };
  const rawStandingCache = new Map<CanFailEntry, Standing>();
  const rawStanding = (c: CanFailEntry): Standing => {
    const cached = rawStandingCache.get(c);
    if (cached !== undefined) return cached;
    const s = standing(c, subject);
    rawStandingCache.set(c, s);
    return s;
  };
  const proofStanding = (c: CanFailEntry): Standing => {
    const s = rawStanding(c);
    return isCurrent(s) && !targetedOutputsMatch(c) ? "changed" : s;
  };
  const proofCurrent = (c: CanFailEntry): boolean => isCurrent(proofStanding(c));
  const rows = shownPerKey(checks, checkKey, subject);
  const proofGroups = new Map<string, CanFailEntry[]>();
  for (const c of canFail) {
    const key = JSON.stringify([checkKey(c), c.breakDescription, c.brokenFiles]);
    proofGroups.set(key, [...(proofGroups.get(key) ?? []), c]);
  }
  const proofs = [...proofGroups.values()].map((all) => [...all].reverse().find(proofCurrent) ?? all.at(-1)!);
  const det = entries.filter((e): e is Extract<Entry, { type: "determinism" }> => e.type === "determinism");
  const artifacts = entries.filter((e): e is Extract<Entry, { type: "artifact" }> => e.type === "artifact");
  out.push(
    where,
    ...elsewhere(subject, [
      // A row for a command the check no longer runs names that command, as the row does.
      ...rows.map(({ shown: e }) => ({ ...e, name: mdCode(e.checkId ?? e.name) + (standing(e, subject) === "redefined" ? ` (${mdCode(e.command)})` : "") })),
      ...proofs.map((e) => ({ ...e, name: `${mdCode(e.checkId ?? e.name)} fail-first`, place: proofStanding(e) })),
      ...det.map((e) => ({ ...e, name: `${mdCode(e.name)} ${e.againstRef ? `against ${mdCode(e.againstRef)}` : "repeat runs"}` })),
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

  const flakyCheckKeys = new Set<string>();
  if (rows.length) {
    out.push("| Check | Result | Time |", "| --- | --- | --- |");
    for (const { shown: c, all } of rows) {
      const command = mdCode(c.command, { table: true });
      const label = c.checkId ? `${mdText(c.checkId)}: ${command}` : c.name !== c.command ? `${mdText(c.name)}: ${command}` : command;
      const failed = c.result.timedOut ? "**timed out**" : c.result.spawnError ? "**could not start**" : `**FAIL** (exit ${c.result.exitCode ?? c.result.signal})`;
      // Runs on the same files as the one shown; runs on other files are not attempts at this result.
      const covers = c.checkId !== undefined ? subject.checks?.[c.checkId]?.covers : undefined;
      const shownFiles = filesKey(c, covers, subject.outputs);
      const sameFiles = all.filter((a) => filesKey(a, covers, subject.outputs) === shownFiles);
      const runs = sameFiles.length;
      const sameDef = sameFiles.filter(
        (a) =>
          a.command === c.command &&
          (a.reproduces ?? "") === (c.reproduces ?? "") &&
          (a.timeoutSeconds ?? null) === (c.timeoutSeconds ?? null),
      );
      const anyFlaky = sameDef.some((a) => Boolean(a.flaky));
      const anyRepeated = sameDef.some((a) => (a.repeat ?? 1) > 1);
      let totalAttempts = 0;
      let totalPasses = 0;
      let totalReproduced = 0;
      for (const a of sameDef) {
        const rep = a.repeat && a.repeat > 1 ? a.repeat : 1;
        totalAttempts += rep;
        totalPasses += a.repeat && a.repeat > 1 ? (a.passes ?? 0) : a.result.passed ? 1 : 0;
        if (c.reproduces) {
          totalReproduced += a.repeat && a.repeat > 1 ? (a.reproduced ?? 0) : showsBug(a) ? 1 : 0;
        }
      }
      const mixed = c.reproduces
        ? (totalReproduced > 0 && totalReproduced < totalAttempts) || (totalPasses > 0 && totalPasses < totalAttempts)
        : totalPasses > 0 && totalPasses < totalAttempts;
      // Never let a single passing rerun hide a measured flake on the exact same unchanged files.
      const multiFlaky = sameDef.length > 1 && (anyFlaky || (anyRepeated && mixed));
      if (c.flaky || multiFlaky) flakyCheckKeys.add(checkKey(c));
      const status = multiFlaky
        ? c.reproduces
          ? `**flaky** (reproduced ${totalReproduced} of ${totalAttempts}, passed ${totalPasses} of ${totalAttempts} across ${sameDef.length} runs)`
          : `**flaky** (passed ${totalPasses} of ${totalAttempts} across ${sameDef.length} runs)`
        : c.flaky
          ? c.reproduces
            ? `**flaky** (reproduced ${c.reproduced ?? 0} of ${c.repeat}, passed ${c.passes ?? 0} of ${c.repeat}${c.notReproduced ? `; not the bug: ${mdText(c.notReproduced)}` : ""})`
            : `**flaky** (passed ${c.passes ?? 0} of ${c.repeat}${c.result.passed ? "" : `; ${failed}`})`
          : c.reproduces && c.result.passed
            ? `${c.repeat && c.repeat > 1 ? `pass (${c.passes ?? c.repeat} of ${c.repeat})` : "pass"}, **the bug looks fixed**: clear \`reproduces\` and re-prove it`
            : showsBug(c)
              ? `reproduces the bug${c.repeat && c.repeat > 1 ? ` (${c.reproduced ?? c.repeat} of ${c.repeat})` : ""}`
              : c.result.passed
                ? `pass${c.repeat && c.repeat > 1 ? ` (${c.passes ?? c.repeat} of ${c.repeat})` : ""}`
                : c.notReproduced
                  ? `${failed}${c.repeat && c.repeat > 1 ? ` (0 of ${c.repeat} reproduced)` : ""}, not the bug: ${mdText(c.notReproduced)}`
                  : `${failed}${c.repeat && c.repeat > 1 ? ` (0 of ${c.repeat} passed)` : ""}`;
      const tries = !multiFlaky && runs > 1 ? ` (${runs} runs, latest shown)` : "";
      const bounds = c.bounds ? ` (bounds: ${mdText(c.bounds)})` : "";
      out.push(`| ${label} | ${status}${bounds}${tries} | ${seconds(c.result.durationMs)} |`);
    }
    out.push("");
  }

  // A repro check that failed in this run, or was proven with a fix, is a bug shown, not a failure.
  const reproduced = new Map<string, string>();
  for (const c of proofs) {
    if (c.verdict !== "reproduces") continue;
    const place = proofStanding(c);
    const proof = isCurrent(place) ? "Fails on this code and passes when" : place === "redefined" ? "Failed for the check before it changed, and passed when" : "Failed on other code and passed when";
    reproduced.set(c.checkId ?? c.name, `${mdText(bare(c.reproduces ?? ""))}. ${proof} ${mdText(clause(c.breakDescription))}.`);
  }
  for (const { shown: c } of rows) {
    const who = c.checkId ?? c.name;
    if (showsBug(c) && !flakyCheckKeys.has(checkKey(c)) && !reproduced.has(who)) reproduced.set(who, `${mdText(bare(c.reproduces ?? ""))}. ${onThisCode(c, subject) ? "Fails on this code" : "Failed on other code"}.`);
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
      const place = proofStanding(c);
      const here = isCurrent(place) ? "this code" : "the code it ran on";
      const files = c.brokenFiles.length ? ` (${c.brokenFiles.slice(0, 4).map((f) => mdCode(f)).join(", ")}${c.brokenFiles.length > 4 ? ", ..." : ""})` : "";
      switch (c.verdict) {
        case "can-fail":
          if (c.crash) out.push(`- ${who} fails when ${what}${files}, **but only because the code stopped loading**: ${mdCode(c.crash)}.`);
          else if (isCurrent(place)) out.push(`- ${who} passes on this code and fails when ${what}${files}${c.times ? `, on all ${c.times} runs` : ""}.`);
          else if (place === "redefined") out.push(`- ${who} fails when ${what}${files}, but that proof is for another command or expect than the check has now. Prove it again.`);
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
        case "no-tests":
          out.push(`- **${who} ran no tests** (${mdCode(c.crash ?? "")}), so its fail-first run when ${what}${files} shows nothing.`);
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
      const against = d.againstRef
        ? ` against ${mdCode(d.againstRef)}${d.againstCommit ? ` (${mdCode(d.againstCommit.slice(0, 10))})` : ""}`
        : "";
      if (d.verdict === "deterministic") out.push(`- ${cmds}${against}: ${mdText(d.reason)}`);
      else if (d.verdict === "nondeterministic" && d.divergence) {
        const v = d.divergence;
        const shown = differingSpans(v.aText, v.bText, v.column);
        const lead = d.againstRef ? `**${cmds}${against} did not match.**` : `**${cmds} is not deterministic.**`;
        const runA = d.runs.find((r) => r.label === v.a);
        const runB = d.runs.find((r) => r.label === v.b);
        const exitNote =
          runA && runB && runA.result.exitCode !== runB.result.exitCode
            ? ` (exit ${runA.result.exitCode ?? runA.result.signal} vs ${runB.result.exitCode ?? runB.result.signal})`
            : "";
        out.push(`- ${lead} ${mdText(v.a)} printed ${shown.a} where ${mdText(v.b)} printed ${shown.b} (compared line ${v.line}${shown.column ? `, column ${shown.column}` : ""})${exitNote}.`);
      } else out.push(`- ${cmds}${against}: inconclusive. ${mdText(d.reason)}`);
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

  if (subject.diffChecks && (subject.diffChecks.files.length > 0 || subject.diffChecks.note)) {
    const isPassingProof = (c: CanFailEntry): boolean => c.restored && !c.crash && (c.verdict === "can-fail" || c.verdict === "reproduces");
    // For any state predicate, take the LATEST attempt per break matching that state and keep it only if it
    // succeeded (so a later `never-fails` on the same state supersedes an earlier `can-fail`, while a one-off
    // timeout override or mismatched output attempt does not discard an earlier matching proof).
    const validProofsWhere = (matchesState: (c: CanFailEntry) => boolean): CanFailEntry[] => {
      const out: CanFailEntry[] = [];
      for (const group of proofGroups.values()) {
        const latest = [...group].reverse().find((c) => isCurrent(rawStanding(c)) && matchesState(c));
        if (latest && isPassingProof(latest)) out.push(latest);
      }
      return out;
    };
    const staleProofs = proofs.filter((c) => isPassingProof(c) && !proofCurrent(c));
    type Bucket = "critical" | "unproven" | "indirect" | "proven";
    const priorityOf: Record<Bucket, number> = { critical: 0, unproven: 1, indirect: 2, proven: 3 };
    const items: { bucket: Bucket; path: string; line: string }[] = [];

    for (const f of subject.diffChecks.files) {
      const label = mdPath(f.path);
      if (f.deleted) {
        const what = f.path === CHECKS_REGISTRY ? "removed check registry" : "removed test or check file";
        items.push({ bucket: "critical", path: f.path, line: `- ${label} (deleted): **${what}** — confirm this was intended.` });
        continue;
      }
      if (f.replacedWith) {
        const kindText = f.replacedWith === "symlink" ? "symbolic link" : "non-regular file";
        const extra = f.committedDeleted
          ? " (also deleted in committed branch)"
          : f.committedReplacedWith
            ? ` (also replaced with a ${f.committedReplacedWith === "symlink" ? "symbolic link" : "non-regular file"} in committed branch)`
            : "";
        items.push({ bucket: "critical", path: f.path, line: `- ${label}: **replaced with a ${kindText}**${extra} — confirm this was intended.` });
        continue;
      }
      if (f.committedReplacedWith) {
        const kindText = f.committedReplacedWith === "symlink" ? "symbolic link" : "non-regular file";
        items.push({
          bucket: "critical",
          path: f.path,
          line: `- ${label}: **replaced with a ${kindText} in committed branch** (restored only in uncommitted local files — commit it or confirm this was intended).`,
        });
        continue;
      }
      if (f.committedDeleted) {
        items.push({
          bucket: "critical",
          path: f.path,
          line: `- ${label}: **deleted in committed branch** (recreated only in uncommitted local files — commit it or confirm removal).`,
        });
        continue;
      }
      if (f.checks) {
        const c = f.checks;
        const parts: string[] = [];
        let critical = false;
        let unproven = false;
        if (c.unreadable) {
          parts.push("**could not be parsed** — fix before merging");
          critical = true;
        }
        if (c.committedDeleted) {
          parts.push("**deleted in committed branch** (restored only in uncommitted local files)");
          critical = true;
        }
        if (c.committedUnreadable) {
          parts.push("**invalid in committed branch** (fixed only in uncommitted local files)");
          critical = true;
        }
        if (c.baselineUnreadable) {
          parts.push("**baseline registry could not be parsed** (cannot verify removals against base)");
          critical = true;
        }
        if (c.removed.length) {
          parts.push(`**removed** ${listOf(c.removed.map((id) => mdCode(id)))}`);
          critical = true;
        }
        if (c.committedRemoved?.length) {
          parts.push(`**removed in committed branch** (restored only locally): ${listOf(c.committedRemoved.map((id) => mdCode(id)))}`);
          critical = true;
        }
        if (c.committedModified?.length) {
          parts.push(`**modified in committed branch** (differs from local working tree): ${listOf(c.committedModified.map((id) => mdCode(id)))}`);
          unproven = true;
        }
        if (c.committedAdded?.length) {
          parts.push(`**added in committed branch** (missing or altered locally): ${listOf(c.committedAdded.map((id) => mdCode(id)))}`);
          unproven = true;
        }
        if (!c.unreadable) {
          const changedIds = [...c.added, ...c.modified];
          // Match registry shape and targeted outputs BEFORE choosing the latest attempt per break so a one-off
          // timeout override does not discard an earlier proof matching the registered check definition.
          const provenIds = changedIds.filter((id) =>
            validProofsWhere((p) => p.checkId === id && matchesRegistryShape(p, subject.checks?.[id]) && targetedOutputsMatch(p)).length > 0,
          );
          const unprovenIds = changedIds.filter((id) => !provenIds.includes(id));
          if (unprovenIds.length) {
            parts.push(`**not re-proven** on this code: ${listOf(unprovenIds.map((id) => mdCode(id)))}`);
            unproven = true;
          }
          if (provenIds.length) parts.push(`re-proven on this code: ${listOf(provenIds.map((id) => mdCode(id)))}`);
        }
        const bucket: Bucket = critical ? "critical" : unproven ? "unproven" : "proven";
        items.push({ bucket, path: f.path, line: `- ${label}: ${parts.join("; ")}.` });
        continue;
      }
      const matchesFileAndTargets = (p: CanFailEntry): boolean => proofMatchesFileState(p, f.path, subject) && targetedOutputsMatch(p);
      const validForFile = validProofsWhere(matchesFileAndTargets);
      const direct = validForFile.filter((p) => proofTargetsFile(p, f.path));
      const staleForFile = [
        ...staleProofs,
        ...validProofsWhere((p) => !matchesFileAndTargets(p)),
      ];
      if (f.committedDiffersFromLocal) {
        if (direct.length) {
          const names = listOf([...new Set(direct.map((p) => mdCode(p.checkId ?? p.name)))]);
          items.push({
            bucket: "unproven",
            path: f.path,
            line: `- ${label}: **committed version differs from local working tree** (proven only on uncommitted local copy via ${names} — commit or revert local changes and re-prove).`,
          });
        } else if (validForFile.length) {
          const names = listOf([...new Set(validForFile.map((p) => mdCode(p.checkId ?? p.name)))]);
          items.push({
            bucket: "unproven",
            path: f.path,
            line: `- ${label}: **committed version differs from local working tree** and no proof directly covers this path (local proofs: ${names}).`,
          });
        } else {
          items.push({
            bucket: "unproven",
            path: f.path,
            line: `- ${label}: **not re-proven** on this code, and **committed version differs from local working tree**.`,
          });
        }
      } else if (direct.length) {
        const names = listOf([...new Set(direct.map((p) => mdCode(p.checkId ?? p.name)))]);
        items.push({ bucket: "proven", path: f.path, line: `- ${label}: re-proven on this code (${names}).` });
      } else if (validForFile.length) {
        const names = listOf([...new Set(validForFile.map((p) => mdCode(p.checkId ?? p.name)))]);
        items.push({
          bucket: "indirect",
          path: f.path,
          line: `- ${label}: **no proof directly covers this path** (current proofs on this code: ${names} — confirm one runs this file).`,
        });
      } else if (staleForFile.length) {
        const staleDirect = staleForFile.filter((p) => proofTargetsFile(p, f.path));
        const staleNames = listOf([...new Set((staleDirect.length ? staleDirect : staleForFile).map((p) => mdCode(p.checkId ?? p.name)))]);
        items.push({
          bucket: "unproven",
          path: f.path,
          line: `- ${label}: **not re-proven** on this code (earlier proof for ${staleNames} ran before this code).`,
        });
      } else {
        items.push({ bucket: "unproven", path: f.path, line: `- ${label}: **not re-proven** on this code with \`va can-fail\`.` });
      }
    }

    // Deletions, removals, and unreadable/replaced files rank highest, followed by unproven, indirect, then proven.
    items.sort((a, b) => priorityOf[a.bucket] - priorityOf[b.bucket] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const shown = items.slice(0, MAX_DIFF_CHECK_LINES);
    const hidden = items.slice(MAX_DIFF_CHECK_LINES);
    out.push("### Changed test and check files", "");
    if (subject.diffChecks.note) out.push(mdText(subject.diffChecks.note), "");
    if (shown.length) {
      out.push(subject.diffChecks.base ? `Changed since ${mdCode(subject.diffChecks.base)}:` : "Changed in uncommitted files:", "");
      for (const item of shown) out.push(item.line);
      if (hidden.length) {
        const counts: Record<Bucket, number> = { critical: 0, unproven: 0, indirect: 0, proven: 0 };
        for (const h of hidden) counts[h.bucket]++;
        const breakdown = [
          counts.critical ? `${counts.critical} deletion/removal/invalid warning${counts.critical === 1 ? "" : "s"}` : "",
          counts.unproven ? `${counts.unproven} not re-proven` : "",
          counts.indirect ? `${counts.indirect} without direct proof` : "",
          counts.proven ? `${counts.proven} re-proven` : "",
        ].filter(Boolean);
        out.push(`- ...and ${hidden.length} more changed test or check file${hidden.length === 1 ? "" : "s"} (${breakdown.join(", ")}).`);
      }
      out.push("");
    }
  }

  out.push("### Not verified", "");
  const nv = notes.filter((n) => n.kind === "not-verified");
  if (nv.length) for (const n of nv) out.push(`- ${mdText(n.text)}`);
  else out.push("- Nothing recorded. Before merging, list what this run did not cover.");
  out.push("");
  return out.join("\n");
}

/**
 * The entries a report shows: all but artifacts whose file was deleted from the run, or replaced with a
 * link, which nothing may link to. A check result goes by the check's registration now: once reproduces is cleared because the bug
 * was fixed, its earlier results read as an ordinary check's, not as a bug still to clear.
 */
export function presentEntries(run: RunInfo, entries: Entry[]): Entry[] {
  let reproducing: Map<string, boolean> | undefined;
  if (run.closed) {
    // Closed runs are frozen at close time: use their frozen check definitions rather than mutating
    // historical reproduction evidence when the live registry later changes.
    if (run.closed.checks) {
      reproducing = new Map(Object.entries(run.closed.checks).map(([id, shape]) => [id, Boolean(shape.reproduces)]));
    }
  } else {
    try {
      reproducing = new Map(loadRegistry(run.repo).checks.map((c) => [c.id, Boolean(c.reproduces)]));
    } catch {
      reproducing = undefined; // A registry that cannot be read changes nothing here; va checks says what is wrong with it.
    }
  }
  return entries.flatMap((e): Entry[] => {
    // A file that is gone, or that a link stands in for, is left out: the report links only files va kept.
    if (e.type === "artifact" && !runFile(run, e.path)) return [];
    if (e.type === "check" && e.reproduces && e.checkId !== undefined && reproducing?.get(e.checkId) === false) {
      const { reproduces: _r, notReproduced: _n, reproduced: _rc, flaky: _f, ...plain } = e;
      const plainFlaky = Boolean(plain.repeat && plain.repeat > 1 && (plain.passes ?? 0) > 0 && (plain.passes ?? 0) < plain.repeat);
      return [plainFlaky ? { ...plain, flaky: true } : plain];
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
  // Before anything is written, so a blank gap changes nothing.
  for (const text of opts.notVerified ?? []) assertNoteText(text, "A not-verified entry");
  for (const text of opts.findings ?? []) assertNoteText(text, "A finding");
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
  if (!run) throw new Error(noRun(repo, opts.runId ?? ""));
  // An open run's report, and a close, name the files on disk as the code checked: never a can-fail break.
  if (!run.closed || opts.close) assertNoBreakOnDisk(repo, "report");
  // Validate --base and build the report subject BEFORE persisting any notes so a failing call changes nothing.
  const existing = readEntries(run);
  const subject = reportSubject(repo, run, presentEntries(run, existing), opts.base);
  // Asking for the same report again must not list a gap or a finding twice.
  const noted = new Set(existing.flatMap((e) => (e.type === "note" ? [`${e.kind} ${sameText(e.text)}`] : [])));
  const note = (kind: "not-verified" | "finding", text: string): void => {
    if (noted.has(`${kind} ${sameText(text)}`)) return;
    noted.add(`${kind} ${sameText(text)}`);
    addEntry(run, { type: "note", id: newEntryId(), at: new Date().toISOString(), kind, text });
  };
  for (const text of opts.notVerified ?? []) note("not-verified", text);
  for (const text of opts.findings ?? []) note("finding", text);
  const entries = presentEntries(run, readEntries(run));
  const markdown = renderReport(run, entries, opts.linkFor, subject);
  const path = writeRunFile(run, "REPORT.md", markdown);
  // Close closes the run it reports, keeping the code this report named. An older run is closed already,
  // and the current one stays open.
  const next = opts.close && run.runId === currentRunId(repo) ? startRun(repo, { closedAs: subject, reported: true }).runId : undefined;
  return { markdown, path, run, entries: entries.length, ...(next ? { next } : {}), ...(before ? { emptyCurrent: current!.runId } : {}) };
}
