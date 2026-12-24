import { basename, posix, resolve } from "node:path";
import { assertNoBreakOnDisk } from "./canFail.js";
import { comparisonText } from "./failureComparison.js";
import { loadRegistry } from "./checks.js";
import { CHECKS_REGISTRY, collectDiffChecks, isTestOrCheckFile } from "./diffChecks.js";
import { realpathNative } from "./exec.js";
import { TOOL_DIRS } from "./files.js";
import { bracesClosed, matchesAny, matchesGlob } from "./glob.js";
import { maskSecrets } from "./secrets.js";
import { bare, clause, trimEndWhile } from "./text.js";
import { addEntry, assertNoteText, checkedOut, checkIds, checkShapes, closedBefore, currentRun, currentRunId, loadRun, metExpectation, newEntryId, noRun, readEntries, runFile, showsBug, startRun, withStateLock, writeRunFile, type CanFailEntry, type CheckEntry, type Checkout, type Entry, type RunInfo } from "./evidence.js";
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
 * the same window in both, starting a little before the first differing character, so long lines that
 * differ mid-line show the diverging region (lines differing only by leading whitespace render the same
 * trimmed span while reporting column 1). Also returns the 1-based column when a line was cut or hidden.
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
    // mdCode trims a leading space, so skip it when slicing from 0 to keep the full 77/80-char window.
    const from = start === 0 && c[0] === " " ? 1 : start;
    const room = 80 - head.length - (c.length > from + 80 - head.length ? 3 : 0);
    return `${head}${c.slice(from, from + room).join("")}${c.length > from + room ? "..." : ""}`;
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

/** Unquoted shell operators that make a command composite or non-simple. */
const UNQUOTED_SHELL_OPERATORS = /[;&|<>#()\n\r]/;
/** Characters that trigger shell expansion (with word splitting) when unquoted. */
const UNQUOTED_WORD_SPLIT = /[`$]/;
/** Character after `$` inside double quotes that triggers shell expansion (a literal trailing `$` such as `"works$"` is safe). */
const DOUBLE_QUOTED_DOLLAR_NEXT = /[A-Za-z_@*#?$!0-9({]/;
/** Script interpreters whose first positional argument is unambiguously the script being executed. */
const SCRIPT_INTERPRETERS = new Set(["sh", "bash", "zsh", "node", "python", "python3", "ruby", "perl", "tsx"]);

/** Normalizes versioned interpreter names (`python3.12`, `pypy3`, `nodejs`) to their canonical interpreter key (S82). */
function canonicalInterpreter(exe: string): string | undefined {
  if (SCRIPT_INTERPRETERS.has(exe)) return exe;
  if (/^python\d+(?:\.\d+)*$/.test(exe) || /^pypy\d*(?:\.\d+)*$/.test(exe)) return "python3";
  if (exe === "nodejs") return "node";
  return undefined;
}
/** Flags of `va formal` that take a following argument value (--repo redirects to another repo and is rejected). */
const FORMAL_VALUE_FLAGS = new Set(["--runner", "--workers", "--timeout"]);
/** Boolean flags of `va formal`. Help and unknown flags disqualify direct attribution. */
const FORMAL_BOOL_FLAGS = new Set(["--no-download", "--json"]);
/** Directories `va formal` skips when walking a directory target (matches formal.ts). */
const FORMAL_SKIP_DIRS = new Set([".git", ...TOOL_DIRS]);

interface ShellToken {
  text: string;
  /** An exit inside unquoted parentheses only stops the nested shell. */
  grouped?: boolean;
  /** True when any unquoted or double-quoted part of this token contained shell expansion or escaping (`$VAR`, `` ` ``, `\`). */
  dynamic: boolean;
  /** True when this token contains runtime shell expansion (`$VAR`, `$(...)`, `` `...` ``), quoted or unquoted. */
  expanded: boolean;
  /** True when an unquoted expansion (`$VAR`, `` `cmd` ``) appeared in this token, allowing shell word splitting into extra argv entries. */
  wordSplit: boolean;
  /** True when an unquoted POSIX pathname/brace glob character (`*`, `?`, `[`, `{`) appeared in the active shell (S154, S166). */
  globbed?: boolean;
  /** True when an unquoted POSIX brace-expansion token (`{a,b}`, `--{a,b}`, `{pytest,...}`, excluding standalone `{`) appeared (S165, S166). */
  braceExpanded?: boolean;
}

interface TokenizedCommand {
  tokens: ShellToken[];
  segments: ShellToken[][];
  /** Subshell ranges in opening order, indexed by segment with an exclusive end. */
  groups?: { start: number; end: number }[];
  /** Unquoted operator that terminated each segment (`&&`, `||`, `|`, `;`, `;;`, `&`, `(`, `)`, `\n`, `\r`, `#`), or undefined at EOF (S146, S150). */
  segmentOps: (string | undefined)[];
  hasOperators: boolean;
  /** True when an unquoted non-linear shell operator (`(`, `)`, `|`, `||`, `;;`, or POSIX background `&`) appeared (S146, S150). */
  hasNonLinearOp: boolean;
  malformed: boolean;
}

/** Advances past POSIX `\\\n` / `\\\r\n` line continuations starting at `pos` (S99). */
function skipLineContinuations(text: string, pos: number): number {
  let k = pos;
  while (k < text.length && text[k] === "\\") {
    if (text[k + 1] === "\n") {
      k += 2;
      continue;
    }
    if (text[k + 1] === "\r" && text[k + 2] === "\n") {
      k += 3;
      continue;
    }
    break;
  }
  return k;
}

/** Whether `text` at `pos` starts a Windows `cmd.exe` `%VAR%` or batch `%0`/`%*`/`%~...` expansion (S102). */
function hasWinPercentExpansionAt(text: string, pos: number): boolean {
  return text[pos] === "%" && /^%(?:[^%"\n\r]+%|[*0-9~])/.test(text.slice(pos));
}

/** Whether an option name before `=` contains a dynamic expansion (`$`, `` ` ``, or Windows `%` before `=`) (S107, S112). */
function hasDynamicFlagName(flagName: string, winMode: boolean): boolean {
  return /[$`]/.test(flagName) || (winMode && flagName.includes("%"));
}

/**
 * Unified shell-word tokenizer preserving literal single-quoted strings, consuming backslash-escaped
 * characters on POSIX (including escaped spaces such as `FOO=my\ value`) while preserving literal Windows
 * backslashes when `winMode` is true (S97), concatenating adjacent quoted and unquoted fragments into one
 * token, distinguishing quoted expansions (`"$NAME"`, including across POSIX line continuations, S99) from
 * unquoted word-splitting expansions (`$FILTER`), splitting compound commands into per-segment argv lists on
 * unquoted shell operators (S52), and flagging unclosed quotes.
 */
export function tokenizeCommand(command: string, winMode = false, opts: { followGroups?: boolean } = {}): TokenizedCommand {
  const segments: ShellToken[][] = [];
  const segmentOps: (string | undefined)[] = [];
  let current: ShellToken[] = [];
  const groups: { start: number; end: number }[] = [];
  const openGroups: number[] = [];
  let hasOperators = false;
  let hasNonLinearOp = false;
  let i = 0;
  const flushSegment = (opToken?: string): void => {
    if (current.length) {
      segments.push(current);
      segmentOps.push(opToken);
      current = [];
    } else if (opts.followGroups && segments.at(-1)?.[0]?.grouped) {
      // For exit status, a group's last command feeds the operator after
      // the closing parenthesis. File attribution keeps the original boundary.
      const last = segmentOps.length - 1;
      if (opToken === ")" || segmentOps[last] === ")") segmentOps[last] = opToken;
    }
  };
  const failMalformed = (): TokenizedCommand => {
    flushSegment();
    return { tokens: segments[0] ?? [], segments, segmentOps, ...(opts.followGroups && { groups }), hasOperators, hasNonLinearOp, malformed: true };
  };
  const skipWsAndContinuations = (): void => {
    while (i < command.length) {
      if (command[i] === " " || command[i] === "\t") {
        i++;
      } else if (!winMode && command[i] === "\\" && command[i + 1] === "\n") {
        i += 2;
      } else if (!winMode && command[i] === "\\" && command[i + 1] === "\r" && command[i + 2] === "\n") {
        i += 3;
      } else {
        break;
      }
    }
  };
  const readWord = ():
    | { malformed: true }
    | {
        malformed: false;
        hasPart: boolean;
        text: string;
        dynamic: boolean;
        expanded: boolean;
        wordSplit: boolean;
        globbed: boolean;
        braceExpanded: boolean;
        sawQuote: boolean;
      } => {
    let text = "";
    let dynamic = false;
    let expanded = false;
    let wordSplit = false;
    let globbed = false;
    let braceExpanded = false;
    let hasPart = false;
    let sawQuote = false;
    while (i < command.length && command[i] !== " " && command[i] !== "\t") {
      const ch = command[i]!;
      // Windows `cmd.exe` treats single quotes as literal characters, not quoting delimiters (S109).
      if (!winMode && ch === "'") {
        const end = command.indexOf("'", i + 1);
        if (end === -1) return { malformed: true };
        const body = command.slice(i + 1, end);
        if (/[\n\r]/.test(body)) {
          hasOperators = true;
          return { malformed: true };
        }
        text += body;
        hasPart = true;
        sawQuote = true;
        i = end + 1;
      } else if (ch === '"') {
        i++;
        let body = "";
        let closed = false;
        while (i < command.length) {
          const dc = command[i]!;
          if (dc === "\n" || dc === "\r") {
            hasOperators = true;
            return { malformed: true };
          }
          if (dc === "\\") {
            if (winMode) {
              // Windows double quotes keep literal path backslashes except runs directly preceding `"`.
              let bs = 0;
              while (i + bs < command.length && command[i + bs] === "\\") bs++;
              if (command[i + bs] === '"') {
                body += "\\".repeat(Math.floor(bs / 2));
                if (bs % 2 === 1) {
                  dynamic = true;
                  body += '"';
                  i += bs + 1;
                  continue;
                }
                i += bs;
                continue;
              }
              body += "\\".repeat(bs);
              i += bs;
              continue;
            }
            if (i + 1 >= command.length) return { malformed: true };
            const next = command[i + 1]!;
            // POSIX double-quoted line continuation (`\\\n` / `\\\r\n`) joins lines without inserting text.
            if (next === "\n") {
              i += 2;
              continue;
            }
            if (next === "\r" && command[i + 2] === "\n") {
              i += 3;
              continue;
            }
            if (next === "\r") {
              hasOperators = true;
              return { malformed: true };
            }
            dynamic = true;
            body += next === '"' || next === "\\" || next === "$" || next === "`" ? next : `\\${next}`;
            i += 2;
            continue;
          }
          if (dc === '"') {
            closed = true;
            i++;
            break;
          }
          // Resolve POSIX line continuations before checking whether `$` starts an expansion (`"$\<newline>TARGET"`) (S99),
          // and detect Windows `%VAR%` expansions inside double quotes (`cmd.exe` expands them even when quoted, S102).
          const afterDollar = !winMode ? (command[skipLineContinuations(command, i + 1)] ?? "") : (command[i + 1] ?? "");
          if (dc === "`" || (dc === "$" && DOUBLE_QUOTED_DOLLAR_NEXT.test(afterDollar)) || (winMode && hasWinPercentExpansionAt(command, i))) {
            dynamic = true;
            expanded = true;
          }
          body += dc;
          i++;
        }
        if (!closed) return { malformed: true };
        text += body;
        hasPart = true;
        sawQuote = true;
      } else if (!winMode && ch === "\\") {
        if (i + 1 >= command.length) return { malformed: true };
        // Unquoted POSIX line continuation (`\\\n` / `\\\r\n`) deletes backslash+newline inside or between words (S55).
        if (command[i + 1] === "\n") {
          i += 2;
          continue;
        }
        if (command[i + 1] === "\r" && command[i + 2] === "\n") {
          i += 3;
          continue;
        }
        if (command[i + 1] === "\r") return { malformed: true };
        dynamic = true;
        text += command[i + 1]!;
        hasPart = true;
        i += 2;
      } else if (winMode && ch === "^") {
        // Windows `cmd.exe` unquoted caret escapes the next character (`^^` -> `^`, `^.` -> `.`) while still expanding `%VAR%` (S117).
        if (i + 1 >= command.length || command[i + 1] === "\n" || command[i + 1] === "\r") {
          return { malformed: true };
        }
        dynamic = true;
        if (hasWinPercentExpansionAt(command, i + 1)) {
          expanded = true;
          wordSplit = true;
        }
        text += command[i + 1]!;
        hasPart = true;
        i += 2;
      } else if (UNQUOTED_SHELL_OPERATORS.test(ch)) {
        if ((ch === "#" && (hasPart || winMode)) || (winMode && ch === ";")) {
          // POSIX starts comments with `#` at word start and separates commands with `;`;
          // Windows `cmd.exe` treats both `#` and `;` literally inside the same command (S108, S113).
          text += ch;
          hasPart = true;
          i++;
          continue;
        }
        break;
      } else {
        if (UNQUOTED_WORD_SPLIT.test(ch) || (winMode && hasWinPercentExpansionAt(command, i))) {
          dynamic = true;
          expanded = true;
          wordSplit = true;
        }
        if (!winMode && (ch === "*" || ch === "?" || ch === "[" || ch === "{")) {
          globbed = true;
          if (ch === "{") braceExpanded = true;
        }
        text += ch;
        hasPart = true;
        i++;
      }
    }
    return {
      malformed: false,
      hasPart,
      text,
      dynamic,
      expanded,
      wordSplit,
      globbed,
      braceExpanded: braceExpanded && text !== "{",
      sawQuote,
    };
  };
  while (i < command.length) {
    skipWsAndContinuations();
    if (i >= command.length) break;
    // Unquoted `#` at the start of a word begins a POSIX shell comment; Windows `cmd.exe` treats `#` as a normal token (S108).
    if (!winMode && command[i] === "#") {
      hasOperators = true;
      flushSegment("#");
      while (i < command.length && command[i] !== "\n" && command[i] !== "\r") i++;
      continue;
    }
    // Redirection operators (`>`, `>>`, `>|`, `>&`, `<`, `<<`, `<<<`, `<&`, `<>`, `&>`, `&>>`) consume
    // their target word without splitting the current command segment's argv (S55).
    const op = command[i]!;
    const next = command[i + 1];
    const next2 = command[i + 2];
    const isAmpRedir = op === "&" && next === ">";
    if (op === ">" || op === "<" || isAmpRedir) {
      hasOperators = true;
      // Dash (`/bin/sh`) parses `&>` / `&>>` as background `&` followed by `>`/`>>`, not a Bash combined redirection (S151).
      if (isAmpRedir && !winMode) hasNonLinearOp = true;
      if (op === "<" && next === "<" && next2 !== "<") {
        // Heredoc (`<<EOF`) spans subsequent lines: conservatively treat as malformed/unparseable.
        return failMalformed();
      }
      if ((op === "<" && next === "<" && next2 === "<") || (isAmpRedir && next2 === ">")) {
        i += 3;
      } else if (
        isAmpRedir ||
        (op === ">" && (next === ">" || next === "|" || next === "&")) ||
        (op === "<" && (next === "&" || next === ">"))
      ) {
        i += 2;
      } else {
        i++;
      }
      skipWsAndContinuations();
      const target = readWord();
      if (target.malformed) return failMalformed();
      continue;
    }
    if (UNQUOTED_SHELL_OPERATORS.test(op) && !(winMode && (op === "#" || op === ";"))) {
      hasOperators = true;
      const isTwoChar = (op === "&" && next === "&") || (op === "|" && next === "|") || (op === ";" && next === ";");
      const opToken = isTwoChar ? op + next : op;
      if (opToken === "(" || opToken === ")" || opToken === "|" || opToken === "||" || opToken === ";;" || (!winMode && opToken === "&")) {
        hasNonLinearOp = true;
      }
      flushSegment(opToken);
      if (opts.followGroups && opToken === "(") {
        openGroups.push(groups.length);
        groups.push({ start: segments.length, end: Infinity });
      }
      if (opToken === ")" && openGroups.length) groups[openGroups.pop()!]!.end = segments.length;
      i += isTwoChar ? 2 : 1;
      continue;
    }
    const word = readWord();
    if (word.malformed) return failMalformed();
    if (word.hasPart) {
      // Pure-digit fd prefix immediately before a redirection (e.g. `2>&1`, `1>out.log`): drop fd without splitting argv.
      if (!word.dynamic && !word.sawQuote && /^\d+$/.test(word.text) && (command[i] === ">" || command[i] === "<")) {
        continue;
      }
      current.push({
        text: word.text,
        ...(openGroups.length ? { grouped: true } : {}),
        dynamic: word.dynamic,
        expanded: word.expanded,
        wordSplit: word.wordSplit,
        ...(word.globbed ? { globbed: true } : {}),
        ...(word.braceExpanded ? { braceExpanded: true } : {}),
      });
    }
  }
  flushSegment();
  return { tokens: segments[0] ?? [], segments, segmentOps, ...(opts.followGroups && { groups }), hasOperators, hasNonLinearOp, malformed: false };
}

/**
 * Splits a shell-operator-free, static command into argv tokens for direct command-only attribution.
 * Returns undefined on any shell operator, unclosed quote, dynamic expansion/escape, or POSIX brace expansion.
 */
function simpleTokens(command: string, winMode = false): ShellToken[] | undefined {
  const parsed = tokenizeCommand(command, winMode);
  if (parsed.malformed || parsed.hasOperators || !parsed.tokens.length) return undefined;
  if (parsed.tokens.some((t) => t.dynamic || t.braceExpanded)) return undefined;
  return parsed.tokens;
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

/** Glob metacharacters that make a cover entry a pattern rather than an exact literal file path. */
const GLOB_META = /[*?[\]{}]/;
/** File extensions recognized when determining whether a test runner command explicitly scopes to specific file(s). */
const EXPLICIT_FILE_RE = /\.(?:[cm]?[jt]sx?|pyw?|rb|go|rs|sh|bash|zsh|tla|cfg|lean)$/i;

type RunnerKind = "node" | "vitest" | "jest" | "mocha" | "pytest" | "ava" | "uvu";

/** Runner-specific option flags that do NOT take a following argument token. */
const RUNNER_BOOL_FLAGS: Record<RunnerKind, ReadonlySet<string>> = {
  node: new Set([
    "--test",
    "--test-only",
    "--test-force-exit",
    "--test-update-snapshots",
    "--experimental-test-coverage",
    "--experimental-test-snapshots",
    "--experimental-test-module-mocks",
    "--watch",
    "--no-warnings",
    "--trace-warnings",
    "--trace-uncaught",
    "--trace-deprecation",
    "--enable-source-maps",
    "--experimental-strip-types",
    "--no-experimental-strip-types",
  ]),
  vitest: new Set([
    "--run",
    "--watch",
    "--no-watch",
    "--coverage",
    "--no-coverage",
    "--silent",
    "--verbose",
    "--passWithNoTests",
    "--pass-with-no-tests",
    "--no-file-parallelism",
    "--isolate",
    "--no-isolate",
    "--globals",
    "--typecheck",
    "--changed",
    "--standalone",
    "--lastFailed",
    "--last-failed",
    "--sinceLastRun",
    "--since-last-run",
    "--update",
    "-u",
    "--ci",
    "--json",
    "--color",
    "--no-color",
    "--no-colors",
  ]),
  jest: new Set([
    "--runInBand",
    "-i",
    "--watch",
    "--watchAll",
    "--coverage",
    "--no-coverage",
    "--silent",
    "--verbose",
    "--passWithNoTests",
    "--ci",
    "--json",
    "--onlyChanged",
    "-o",
    "--findRelatedTests",
    "--changedFilesWithAncestor",
    "--onlyFailures",
    "-f",
    "--lastCommit",
    "--runTestsByPath",
    "--updateSnapshot",
    "-u",
    "--detectOpenHandles",
    "--forceExit",
    "--listTests",
    "--color",
    "--no-color",
    "--colors",
    "--no-colors",
  ]),
  mocha: new Set([
    "--watch",
    "-w",
    "--bail",
    "-b",
    "--parallel",
    "-p",
    "--exit",
    "--forbid-only",
    "--forbid-pending",
    "--recursive",
    "--check-leaks",
    "--full-trace",
    "--color",
    "--no-color",
    "--colors",
    "--no-colors",
  ]),
  pytest: new Set([
    "-q",
    "--quiet",
    "-v",
    "-vv",
    "-vvv",
    "--verbose",
    "-x",
    "--exitfirst",
    "-s",
    "-l",
    "--showlocals",
    "--strict-markers",
    "--strict-config",
    "--no-header",
    "--no-summary",
    "--collect-only",
    "--co",
    "--lf",
    "--last-failed",
    "--ff",
    "--failed-first",
    "--nf",
    "--new-first",
    "--sw",
    "--stepwise",
    "--sw-skip",
    "--stepwise-skip",
    "--pyargs",
    "--pdb",
    "--trace",
  ]),
  ava: new Set(["--watch", "-w", "--verbose", "-v", "--tap", "-T", "--serial", "-s", "--fail-fast", "--reset-cache", "--no-worker-threads", "--color", "--no-color"]),
  uvu: new Set(["-b", "--bail", "--color", "--no-color"]),
};

/** Runner-specific option flags that consume the next argument token as their value. */
const RUNNER_VALUE_FLAGS: Record<RunnerKind, ReadonlySet<string>> = {
  node: new Set([
    "--test-name-pattern",
    "--test-skip-pattern",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-concurrency",
    "--test-timeout",
    "--test-shard",
    "--test-isolation",
    "--test-global-setup",
    "--test-coverage-exclude",
    "--test-coverage-include",
    "--test-coverage-branches",
    "--test-coverage-functions",
    "--test-coverage-lines",
    "--test-rerun-failures",
    "-r",
    "--require",
    "--import",
    "--loader",
    "--conditions",
    "-C",
    "--env-file",
    "--env-file-if-exists",
    "--watch-path",
    "--cpu-prof-dir",
    "--heap-prof-dir",
  ]),
  vitest: new Set([
    "-c",
    "--config",
    "-r",
    "-t",
    "--testNamePattern",
    "--reporter",
    "--reporters",
    "--outputFile",
    "--output-file",
    "--pool",
    "--dir",
    "--root",
    "--exclude",
    "--ignore",
    "--include",
    "--related",
    "--project",
    "--projects",
    "--environment",
    "--maxWorkers",
    "--minWorkers",
    "--shard",
    "--timeout",
    "--testTimeout",
    "--hookTimeout",
    "--teardownTimeout",
    "--sequence.seed",
  ]),
  jest: new Set([
    "-c",
    "--config",
    "-t",
    "--testNamePattern",
    "--reporters",
    "--outputFile",
    "--rootDir",
    "--root-dir",
    "--testPathIgnorePatterns",
    "--test-path-ignore-patterns",
    "--testPathPattern",
    "--testPathPatterns",
    "--testMatch",
    "--testRegex",
    "--changedSince",
    "--coverageDirectory",
    "--maxWorkers",
    "-w",
    "--shard",
    "--testTimeout",
    "--setupFiles",
    "--setupFilesAfterEnv",
    "--projects",
    "--selectProjects",
    "--ignoreProjects",
  ]),
  mocha: new Set([
    "-c",
    "--config",
    "-r",
    "--require",
    "-g",
    "--grep",
    "-f",
    "--fgrep",
    "-R",
    "--reporter",
    "-O",
    "--reporter-options",
    "-t",
    "--timeout",
    "--exclude",
    "--ignore",
    "--file",
    "--spec",
    "--extension",
    "--jobs",
    "-j",
  ]),
  pytest: new Set([
    "-k",
    "-m",
    "-c",
    "-o",
    "-n",
    "-W",
    "-p",
    "-r",
    "--rootdir",
    "--confcutdir",
    "--basetemp",
    "--junitxml",
    "--junit-xml",
    "--ignore",
    "--ignore-glob",
    "--deselect",
    "--override-ini",
    "--ini",
    "--log-file",
    "--result-log",
    "--maxfail",
    "--durations",
    "--durations-min",
    "--tb",
    "--capture",
    "--color",
    "--import-mode",
    "--lfnf",
    "--last-failed-no-failures",
    "--cov",
    "--cov-report",
    "--cov-config",
    "--html",
    "--json-report-file",
  ]),
  ava: new Set(["-c", "--config", "-m", "--match", "-T", "--timeout", "--concurrency", "--node-arguments", "--files"]),
  uvu: new Set(["-r", "--require", "-i", "--ignore", "-c", "--cwd"]),
};

/** The command string passed to a POSIX shell, excluding options and arguments to the script. */
export function inlineShellCommand(segment: readonly ShellToken[]) {
  const { rest } = stripLeadingEnvTokens(segment);
  if (!rest[0] || !/^(?:ba|da|z|k|a)?sh$/.test(exeName(rest[0].text))) return;
  let dashC = false;
  let pipefail = false;
  let errexit = false;
  let i = 1;
  for (; i < rest.length; i++) {
    const opt = rest[i]!.text;
    if (opt === "--") {
      i++;
      break;
    }
    if (opt === "--rcfile" || opt === "--init-file") i++;
    else if (/^[-+][a-zA-Z]+$/.test(opt)) {
      if (opt.startsWith("-") && opt.includes("c")) dashC = true;
      if (opt.includes("e")) errexit = opt.startsWith("-");
      // Bash consumes an option name after both -o/+o and -O/+O (shopt).
      if (/[oO]/.test(opt)) {
        const name = rest[++i]?.text;
        if (opt.includes("o") && name === "pipefail") pipefail = opt.startsWith("-");
        if (opt.includes("o") && name === "errexit") errexit = opt.startsWith("-");
      }
    } else if (!opt.startsWith("--")) break;
  }
  if (!dashC) return;
  const body = rest[i];
  return { command: body?.expanded || body?.globbed ? undefined : body?.text, pipefail, errexit };
}

/** Reporting and setup must agree that an option value is not a file selected for testing. */
export function usesNodeTestDiscovery(command: string): boolean {
  return tokenizeCommand(command).segments.some((args) => {
    if (args[0]?.text !== "node") return false;
    let testing = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!.text;
      if (arg === "--") return testing && i === args.length - 1;
      if (arg === "--test") testing = true;
      else if (RUNNER_VALUE_FLAGS.node.has(arg)) i++;
      else if (!arg.startsWith("-")) return false;
    }
    return testing;
  });
}

/**
 * Runner-specific flags (boolean or value-taking) that select a subset of test files, projects,
 * shards, or changed tests in ways we cannot statically map to exact repo paths. When present,
 * wildcard `covers` credit is withheld (S47).
 */
const RUNNER_SELECTOR_FLAGS: Record<RunnerKind, ReadonlySet<string>> = {
  node: new Set([
    "--test-shard",
    "--test-rerun-failures",
    "--test-only",
    "--test-name-pattern",
    "--test-skip-pattern",
    "--env-file",
    "--env-file-if-exists",
  ]),
  vitest: new Set([
    "-c",
    "--config",
    "-t",
    "--testNamePattern",
    "--project",
    "--projects",
    "--shard",
    "--changed",
    "--related",
    "--include",
    "--standalone",
    "--lastFailed",
    "--last-failed",
    "--sinceLastRun",
    "--since-last-run",
  ]),
  jest: new Set([
    "-c",
    "--config",
    "-t",
    "--testNamePattern",
    "--testPathPattern",
    "--testPathPatterns",
    "--testMatch",
    "--testRegex",
    "--projects",
    "--selectProjects",
    "--ignoreProjects",
    "--shard",
    "--findRelatedTests",
    "--onlyChanged",
    "-o",
    "--changedSince",
    "--changedFilesWithAncestor",
    "--onlyFailures",
    "-f",
    "--lastCommit",
    "--listTests",
  ]),
  mocha: new Set(["-c", "--config", "--spec", "--extension", "-g", "--grep", "-f", "--fgrep"]),
  pytest: new Set([
    "-c",
    "-o",
    "--override-ini",
    "--confcutdir",
    "--ini",
    "--lf",
    "--last-failed",
    "--lfnf",
    "--last-failed-no-failures",
    "--sw",
    "--stepwise",
    "--sw-skip",
    "--stepwise-skip",
    "--collect-only",
    "--co",
    "--pyargs",
    "-m",
    "-k",
  ]),
  ava: new Set(["-c", "--config", "--files", "-m", "--match"]),
  uvu: new Set([]),
};

const PY_WRAPPER_BOOL_FLAGS = new Set([
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--isolated",
  "--no-project",
  "--no-sync",
  "--frozen",
  "--locked",
  "--offline",
  "--all-extras",
  "--all-groups",
  "--no-default-groups",
  "--all-packages",
  "--dev",
  "--no-dev",
  "--no-editable",
  "--no-config",
  "--managed-python",
  "--no-managed-python",
  "--no-python-downloads",
  "--exact",
  "--active",
  "--gui-script",
  "--no-env-file",
  "--no-build-isolation",
  "--no-binary",
  "--refresh",
  "--reinstall",
  "--upgrade",
  "-U",
  "--native-tls",
  "--compile-bytecode",
  "-n",
  "--no-interaction",
  "--no-ansi",
  "--ansi",
  "--no-plugins",
  "--no-cache",
]);

const PY_WRAPPER_VALUE_FLAGS = new Set([
  "-p",
  "--python",
  "--with",
  "--with-requirements",
  "--with-req",
  "--with-editable",
  "--group",
  "--only-group",
  "--no-group",
  "--extra",
  "--package",
  "--env-file",
  "--env-file-if-exists",
  "--config-file",
  "--config-setting",
  "--config-settings",
  "--config-setting-package",
  "--cache-dir",
  "--from",
  "--directory",
  "--project",
  "--index",
  "--default-index",
  "--index-url",
  "--extra-index-url",
  "--index-strategy",
  "--keyring-provider",
  "--find-links",
  "-f",
  "--constraints",
  "-c",
  "--build-constraint",
  "-b",
  "--python-preference",
  "--resolution",
  "--prerelease",
  "--fork-strategy",
  "--exclude-newer",
  "--exclude-newer-package",
  "--link-mode",
  "--color",
  "--allow-insecure-host",
  "--reinstall-package",
  "--upgrade-package",
  "--no-binary-package",
  "--only-binary-package",
  "--no-build-isolation-package",
  "--concurrent-downloads",
  "--concurrent-builds",
  "--concurrent-installs",
  "-C",
]);
// Working-directory flags differ per Python wrapper: `uv`/`uvx` use `--directory` (`-C` is `--config-setting`),
// while `poetry` accepts both `-C` and `--directory` (S79, S84).
function isPyWrapperRootFlag(wrapper: string, flag: string): boolean {
  if (wrapper === "uv" || wrapper === "uvx") return flag === "--directory";
  if (wrapper === "poetry") return flag === "-C" || flag === "--directory";
  return false;
}

/** Node.js normalizes `_` to `-` in long `--` flags in both argv and `NODE_OPTIONS` (S78). */
function normalizeNodeFlag(flag: string): string {
  return flag.startsWith("--") ? `--${flag.slice(2).replace(/_/g, "-")}` : flag;
}

const EXCLUDE_VALUE_FLAGS = new Set([
  "--exclude",
  "--ignore",
  "--ignore-glob",
  "--testPathIgnorePatterns",
  "--test-path-ignore-patterns",
  "--deselect",
]);

function isExcludeValueFlag(flag: string): boolean {
  return EXCLUDE_VALUE_FLAGS.has(flag) || flag.startsWith("--exclude.");
}

const REGEX_EXCLUDE_FLAGS = new Set(["--testPathIgnorePatterns", "--test-path-ignore-patterns"]);

const WRAPPER_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--cwd", "--prefix", "--dir", "--filter", "-F", "-C", "-w", "--workspace"]);
const WRAPPER_ROOT_FLAGS = new Set(["-c", "--cwd", "--prefix", "--dir", "-C", "-w", "--workspace"]);
const NPM_EXEC_VALUE_FLAGS = new Set(["-p", "--package", "--prefix", "-C", "-w", "--workspace"]);
const NPM_EXEC_ROOT_FLAGS = new Set(["--prefix", "-C", "-w", "--workspace"]);
const ENV_ASSIGN_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.source;
const ENV_ASSIGN_RE = new RegExp(ENV_ASSIGN_TOKEN);
const WATCHED_ENV_VARS = new Set(["PYTEST_ADDOPTS", "NODE_OPTIONS", "UV_ENV_FILE", "UV_WORKING_DIR", "CDPATH"]);
const CHILD_WATCHED_ENV_VARS = new Set(["PYTEST_ADDOPTS", "NODE_OPTIONS", "UV_ENV_FILE", "UV_WORKING_DIR"]);

/**
 * Resolves a variable name to its canonical watched name: exact match always, case-insensitive for all
 * watched vars under `cmd.exe` (`winShell`), and case-insensitive for native Windows subprocess env vars
 * (`PYTEST_ADDOPTS`, `NODE_OPTIONS`, `UV_ENV_FILE`, `UV_WORKING_DIR`) on Windows checkouts even under Bash (S167, S170).
 */
function watchedEnvAlias(key: string, winRepo: boolean, winShell: boolean): string | undefined {
  if (WATCHED_ENV_VARS.has(key)) return key;
  const upper = key.toUpperCase();
  if (winShell && WATCHED_ENV_VARS.has(upper)) return upper;
  if (winRepo && CHILD_WATCHED_ENV_VARS.has(upper)) return upper;
  return undefined;
}
const ENV_SETTING_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly", "set"]);
const POSIX_SPECIAL_BUILTINS = new Set([
  ":",
  ".",
  "break",
  "continue",
  "eval",
  "exec",
  "exit",
  "export",
  "readonly",
  "return",
  "set",
  "shift",
  "times",
  "trap",
  "unset",
]);
const CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "elif",
  "else",
  "then",
  "fi",
  "while",
  "until",
  "for",
  "case",
  "esac",
  "do",
  "done",
  "select",
  "function",
  "{",
  "}",
  "!",
]);
const RAW_EXCLUDE_OR_ROOT_FLAG =
  /(?:^|[\s'"])(?:--exclude(?:\.[^\s='"]*)?|--ignore|--ignore-glob|--testPathIgnorePatterns|--test-path-ignore-patterns|--deselect|--root|--rootDir|--root-dir|--rootdir|--dir|--directory|-r|--prefix|--cwd)(?:=|[\s'"]|$)/;

interface EnvVarEntry {
  val: string;
  dynamic: boolean;
}

function parseEnvAssign(tok: ShellToken, winShell = false): { key: string; val: string; dynamic: boolean } | undefined {
  if (!ENV_ASSIGN_RE.test(tok.text)) return undefined;
  const eq = tok.text.indexOf("=");
  const isAppend = eq > 0 && tok.text[eq - 1] === "+";
  const rawKey = isAppend ? tok.text.slice(0, eq - 1) : tok.text.slice(0, eq);
  const upperKey = rawKey.toUpperCase();
  const key = winShell && WATCHED_ENV_VARS.has(upperKey) ? upperKey : rawKey;
  const val = tok.text.slice(eq + 1);
  // Append assignments (`VAR+=...`) depend on an unknown ambient value, so treat them as dynamic (S126).
  return { key, val, dynamic: tok.expanded || tok.wordSplit || isAppend };
}

function stripLeadingEnvTokens(
  tokens: readonly ShellToken[],
  winRepo = false,
  inheritedEnv?: ReadonlyMap<string, EnvVarEntry>,
  winShell = winRepo,
): { rest: ShellToken[]; uncertain: boolean; envVars: Map<string, EnvVarEntry>; ownKeys: Set<string>; sawControlKeyword: boolean } {
  const envVars = new Map<string, EnvVarEntry>(inheritedEnv);
  const ownKeys = new Set<string>();
  let sawControlKeyword = false;
  if (tokens.some((t) => t.braceExpanded)) {
    return { rest: [...tokens], uncertain: true, envVars, ownKeys, sawControlKeyword };
  }
  let i = 0;
  let allowEnvAssign = true;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    const tokDyn = tok.expanded || tok.wordSplit;
    if (allowEnvAssign) {
      const assign = parseEnvAssign(tok, winShell);
      if (assign) {
        envVars.set(assign.key, { val: assign.val, dynamic: assign.dynamic });
        ownKeys.add(assign.key);
        i++;
        continue;
      }
    }
    if (tokDyn) break;
    const cmd = exeName(tok.text, winRepo);
    if (cmd === "env") {
      i++;
      while (i < tokens.length) {
        const opt = tokens[i]!;
        if (opt.expanded || opt.wordSplit) return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
        if (opt.text === "--") {
          i++;
          break;
        }
        if (opt.text === "-i" || opt.text === "--ignore-environment" || opt.text === "-0" || opt.text === "--null" || /^-[i0]+$/.test(opt.text)) {
          if (opt.text.includes("i") || opt.text === "--ignore-environment") envVars.clear();
          i++;
          continue;
        }
        if (opt.text === "-u" || opt.text === "--unset") {
          if (i + 1 >= tokens.length || tokens[i + 1]!.wordSplit || tokens[i + 1]!.expanded || Boolean(tokens[i + 1]!.globbed)) {
            return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
          }
          const rawKey = tokens[i + 1]!.text;
          const delKey = winShell && WATCHED_ENV_VARS.has(rawKey.toUpperCase()) ? rawKey.toUpperCase() : rawKey;
          envVars.delete(delKey);
          i += 2;
          continue;
        }
        if (opt.text.startsWith("-u") || opt.text.startsWith("--unset=")) {
          const rawKey = opt.text.startsWith("-u") ? opt.text.slice(2) : opt.text.slice("--unset=".length);
          const delKey = winShell && WATCHED_ENV_VARS.has(rawKey.toUpperCase()) ? rawKey.toUpperCase() : rawKey;
          envVars.delete(delKey);
          i++;
          continue;
        }
        if (opt.text.startsWith("-")) {
          return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
        }
        break;
      }
      allowEnvAssign = true;
      continue;
    }
    // Unwrap POSIX shell grouping/keyword prefixes (`{`, `!`, `if`, `then`, `do`, `else`, `elif`, `while`, `until`) preserving env assignment parsing (S128, S136).
    if (
      tok.text === "{" ||
      tok.text === "!" ||
      tok.text === "if" ||
      tok.text === "then" ||
      tok.text === "do" ||
      tok.text === "else" ||
      tok.text === "elif" ||
      tok.text === "while" ||
      tok.text === "until"
    ) {
      sawControlKeyword = true;
      i++;
      allowEnvAssign = true;
      continue;
    }
    // Unwrap POSIX shell prefix builtins/wrappers (`exec`, `command`, `builtin`, `nohup`, `time`, `timeout`, `nice`, `stdbuf`)
    // so nested `env` and runner commands stay inspected strictly at command positions (S122, S128, S132).
    if (cmd === "exec" || cmd === "command" || cmd === "builtin" || cmd === "nohup" || cmd === "time") {
      i++;
      while (i < tokens.length) {
        const opt = tokens[i]!;
        if (opt.expanded || opt.wordSplit) return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
        if (opt.text === "--") {
          i++;
          break;
        }
        if (!opt.text.startsWith("-") || opt.text === "-") break;
        if (cmd === "exec" && (opt.text === "-a" || (opt.text.startsWith("-a") && opt.text.length > 2))) {
          if (opt.text === "-a") {
            if (i + 1 >= tokens.length || tokens[i + 1]!.wordSplit || tokens[i + 1]!.expanded) {
              return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
            }
            i += 2;
          } else {
            i++;
          }
          continue;
        }
        if (cmd === "exec" && /^-[cl]+$/.test(opt.text)) {
          if (opt.text.includes("c")) envVars.clear();
          i++;
          continue;
        }
        if ((cmd === "command" || cmd === "time") && opt.text === "-p") {
          i++;
          continue;
        }
        return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
      }
      allowEnvAssign = cmd === "time";
      continue;
    }
    if (cmd === "timeout" || cmd === "gtimeout") {
      i++;
      while (i < tokens.length) {
        const opt = tokens[i]!;
        if (opt.expanded || opt.wordSplit) return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
        if (opt.text === "--") {
          i++;
          break;
        }
        if (!opt.text.startsWith("-") || opt.text === "-") break;
        const eq = opt.text.indexOf("=");
        const name = eq !== -1 ? opt.text.slice(0, eq) : opt.text;
        if (name === "--preserve-status" || name === "--foreground" || name === "-v" || name === "--verbose") {
          i++;
          continue;
        }
        if (name === "-k" || name === "--kill-after" || name === "-s" || name === "--signal") {
          if (eq !== -1) {
            i++;
            continue;
          }
          if (i + 1 >= tokens.length || tokens[i + 1]!.wordSplit || tokens[i + 1]!.expanded) {
            return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
          }
          i += 2;
          continue;
        }
        if ((opt.text.startsWith("-k") || opt.text.startsWith("-s")) && opt.text.length > 2) {
          i++;
          continue;
        }
        return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
      }
      const dur = tokens[i];
      if (!dur || dur.expanded || dur.wordSplit) return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
      i++;
      allowEnvAssign = false;
      continue;
    }
    if (cmd === "nice" || cmd === "stdbuf") {
      i++;
      while (i < tokens.length) {
        const opt = tokens[i]!;
        if (opt.expanded || opt.wordSplit) return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
        if (opt.text === "--") {
          i++;
          break;
        }
        if (!opt.text.startsWith("-") || opt.text === "-") break;
        const eq = opt.text.indexOf("=");
        const name = eq !== -1 ? opt.text.slice(0, eq) : opt.text;
        const isValFlag =
          cmd === "nice"
            ? name === "-n" || name === "--adjustment"
            : name === "-i" || name === "-o" || name === "-e" || name === "--input" || name === "--output" || name === "--error";
        if (isValFlag) {
          if (eq !== -1) {
            i++;
            continue;
          }
          if (i + 1 >= tokens.length || tokens[i + 1]!.wordSplit || tokens[i + 1]!.expanded) {
            return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
          }
          i += 2;
          continue;
        }
        if (
          (cmd === "nice" && (/^-\d+$/.test(opt.text) || (opt.text.startsWith("-n") && opt.text.length > 2))) ||
          (cmd === "stdbuf" && /^-[ioe].+/.test(opt.text))
        ) {
          i++;
          continue;
        }
        return { rest: tokens.slice(i), uncertain: true, envVars, ownKeys, sawControlKeyword };
      }
      allowEnvAssign = false;
      continue;
    }
    break;
  }
  return { rest: tokens.slice(i), uncertain: false, envVars, ownKeys, sawControlKeyword };
}

function isRunnerRootFlag(runner: RunnerKind, flag: string): boolean {
  if (runner === "vitest") return flag === "--root" || flag === "-r";
  if (runner === "jest") return flag === "--rootDir" || flag === "--root-dir";
  if (runner === "pytest") return flag === "--rootdir";
  if (runner === "uvu") return flag === "--cwd" || flag === "-c";
  return false;
}

function isRunnerDirFlag(runner: RunnerKind, flag: string): boolean {
  return runner === "vitest" && flag === "--dir";
}

function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("//");
}

function repoRootsPosix(repo: string): string[] {
  const out = new Set<string>();
  const add = (p: string): void => {
    // Only convert backslashes to `/` on Windows drive/UNC roots; on POSIX repos `\` is a literal path character (S100).
    const slash = isWindowsPath(p) ? p.replace(/\\/g, "/") : p;
    let norm = slash.startsWith("//") ? `//${posix.normalize(slash.slice(2))}` : posix.normalize(slash);
    // Preserve trailing `/` on Windows drive roots (`Z:/`) and POSIX root (`/`) so drive-root repos keep Windows mode (S110).
    if (/^[A-Za-z]:\/+$/.test(norm)) {
      norm = `${norm.slice(0, 2)}/`;
    } else if (norm !== "/") {
      norm = norm.replace(/\/+$/, "");
    }
    if (norm) out.add(norm);
  };
  add(repo);
  try {
    add(realpathNative(repo));
  } catch {
    // Non-existent synthetic repo path (e.g. unit test fixture): keep the literal path.
  }
  return [...out];
}

function isWindowsRepo(roots: readonly string[]): boolean {
  return roots.some((r) => /^[A-Za-z]:\//.test(r) || r.startsWith("//"));
}

function stripRepoPrefix(pathPosix: string, roots: readonly string[]): string | undefined {
  const winRepo = isWindowsRepo(roots);
  const cmpPath = winRepo ? pathPosix.toLowerCase() : pathPosix;
  for (const root of roots) {
    const cmpRoot = winRepo ? root.toLowerCase() : root;
    if (cmpPath === cmpRoot) return "";
    if (cmpRoot.endsWith("/")) {
      if (cmpPath.startsWith(cmpRoot)) return pathPosix.slice(root.length);
    } else if (cmpPath.startsWith(`${cmpRoot}/`)) {
      return pathPosix.slice(root.length + 1);
    }
  }
  return undefined;
}

function isAbsolutePosixOrWin(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}

function normalizeAbsolutePath(p: string): string {
  const drive = p.match(/^([A-Za-z]:)(\/.*)?$/);
  if (drive) {
    const rest = posix.normalize(drive[2] || "/");
    return `${drive[1]}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  const unc = p.match(/^(\/\/[^/]+\/[^/]+)(\/.*)?$/);
  if (unc) {
    const rest = posix.normalize(unc[2] || "/");
    return `${unc[1]}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  return posix.normalize(p);
}

function resolveWithRoot(base: string, rel: string): string {
  // Resolve relative paths with `..` against Windows drive roots, UNC roots, or POSIX roots
  // deterministically regardless of host OS (S103).
  const drive = base.match(/^([A-Za-z]:)(\/.*)?$/);
  if (drive) {
    const rest = posix.normalize(`${drive[2] || "/"}/${rel}`);
    return `${drive[1]}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  const unc = base.match(/^(\/\/[^/]+\/[^/]+)(\/.*)?$/);
  if (unc) {
    const rest = posix.normalize(`${unc[2] || "/"}/${rel}`);
    return `${unc[1]}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  return posix.resolve(base, rel);
}

function normalizePathInRepo(rawPath: string, roots: readonly string[], relBase?: string): string | undefined {
  const winRepo = isWindowsRepo(roots);
  // Keep literal backslashes intact on POSIX repos so `"test\unit\test_a.py"` is never misread as `test/unit/test_a.py` (S96).
  const p = winRepo ? rawPath.replace(/\\/g, "/") : rawPath;
  // Leading tilde (`~`, `~/...`, `~user/...`) expands to a home directory outside the repo (S63).
  if (p.startsWith("~")) return undefined;
  // Reject Windows drive-relative paths (`D:other\test_a.py`) whose target depends on another drive's cwd (S101).
  if (winRepo && /^[A-Za-z]:(?!\/)/.test(p)) return undefined;
  if (isAbsolutePosixOrWin(p)) {
    // Check containment strictly on the normalized absolute path so `/repo/a/../../other` never slips through.
    const normalized = normalizeAbsolutePath(p);
    const stripped = stripRepoPrefix(normalized, roots);
    if (stripped === undefined || stripped === ".." || stripped.startsWith("../")) return undefined;
    return normRel(stripped);
  }
  const combined = relBase ? posix.join(relBase, p) : p;
  if (combined.split("/").includes("..")) {
    const base = roots[0];
    if (!base) return undefined;
    const resolved = resolveWithRoot(base, combined);
    const stripped = stripRepoPrefix(resolved, roots);
    if (stripped === undefined || stripped === ".." || stripped.startsWith("../")) return undefined;
    return normRel(stripped);
  }
  const normalized = posix.normalize(combined);
  if (normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized === "." ? "" : normRel(normalized);
}

function targetPathFor(runner: RunnerKind, token: string, roots: readonly string[], relBase?: string): string | undefined {
  let raw = token;
  if (runner === "pytest") raw = raw.split("::")[0]!;
  else if (runner === "vitest") raw = raw.replace(/:\d+(?::\d+)*$/, "");
  return normalizePathInRepo(raw, roots, relBase);
}

/** Whether `pat` has unclosed `{`/`[` or stray `}` so our glob matcher would misread it literally. */
function hasMalformedGlob(pat: string): boolean {
  if (!bracesClosed(pat)) return true;
  let depth = 0;
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth < 0) return true;
    } else if (c === "[") {
      let j = i + (pat[i + 1] === "!" || pat[i + 1] === "^" ? 3 : 2);
      while (j < pat.length && pat[j] !== "]" && pat[j] !== "/") j++;
      if (j >= pat.length || pat[j] !== "]") return true;
      i = j;
    }
  }
  return depth !== 0;
}

type ExclusionKind = "glob" | "regex" | "nodeid" | "fnmatch" | "literal";

interface ExclusionPattern {
  raw: string;
  regex: boolean;
  /** Semantic matching mode for runner-specific exclusion flags (`--deselect`, `--ignore-glob`, pytest `--ignore`) (S65–S67). */
  kind?: ExclusionKind;
  /** When true, resolve relative paths against `cwdBase` (invocation directory) instead of `--rootdir` (S70). */
  fromCwd?: boolean;
  /** Invocation working directory when `fromCwd` is true (undefined means repo root). */
  cwdBase?: string;
  /** Per-exclusion root/dir resolution bases preserved when aggregating compound segments (S144). */
  bases?: readonly string[];
}

/** Python `fnmatch` semantics used by pytest `--ignore-glob` (`*` and `?` span `/`, `[!x]` negates; applies `ntpath.normcase` on Windows, S67, S111, S116, S120, S121). */
function matchesFnmatch(str: string, pat: string, caseInsensitive = false): boolean {
  // Match Python's `ntpath.normcase` on Windows: convert `/` to `\` and lowercase both sides before translating `[...]` (S116, S120).
  const s = caseInsensitive ? str.replace(/\//g, "\\").toLowerCase() : str;
  const p = caseInsensitive ? pat.replace(/\//g, "\\").toLowerCase() : pat;
  let re = "^";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*") {
      re += ".*";
    } else if (c === "?") {
      re += ".";
    } else if (c === "[") {
      let j = i + 1;
      if (j < p.length && p[j] === "!") j++;
      if (j < p.length && p[j] === "]") j++;
      while (j < p.length && p[j] !== "]") j++;
      if (j >= p.length) {
        re += "\\[";
      } else {
        // Escape `\` and literal `]` inside the character class so leading `]` (e.g. `[]_]`) never closes `[` early (S121).
        let stuff = p.slice(i + 1, j).replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
        if (stuff.startsWith("!")) stuff = `^${stuff.slice(1)}`;
        else if (stuff.startsWith("^")) stuff = `\\${stuff}`;
        re += `[${stuff}]`;
        i = j;
      }
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  try {
    // Use `su` flags so `.` and `[!...]` match full Unicode code points (including supplementary planes like `𠮷`) like Python `fnmatch` (S125).
    return new RegExp(re, "su").test(s);
  } catch {
    return true;
  }
}

interface CommandScope {
  /** When set, wildcard `covers` globs only grant direct credit to files in this set. */
  scoped?: Set<string>;
  /** Name filters and compound commands can narrow literal covers without granting glob credit. */
  literalTargets?: Set<string>;
  literalRoots?: Set<string>;
  /** When set (e.g. via `--root packages/ui` or `--dir`), wildcard `covers` globs only credit files under this root. */
  rootPrefix?: string;
  /** Additional base directories against which relative exclusions may resolve (e.g. both `--dir` and `--root`). */
  excludeBases?: string[];
  /** Patterns/directories/regexes explicitly passed to an exclusion flag. */
  excluded: ExclusionPattern[];
}

function isExcludedByCommand(file: string, exclusions: readonly ExclusionPattern[], roots: readonly string[], excludeBases?: readonly string[]): boolean {
  for (const ex of exclusions) {
    const raw = ex.raw.trim();
    if (!raw) return true;
    const kind: ExclusionKind = ex.kind ?? (ex.regex ? "regex" : "glob");
    if (kind === "regex") {
      const winRepo = isWindowsRepo(roots);
      try {
        const re = new RegExp(raw);
        const matchesRoot = roots.some((r) => {
          // Join trailing-slash roots (`Z:/`, `/`) with a single separator (S115).
          const full = r.endsWith("/") ? `${r}${file}` : `${r}/${file}`;
          return re.test(full) || (winRepo && re.test(full.replace(/\//g, "\\")));
        });
        if (re.test(file) || re.test(`/${file}`) || matchesRoot) return true;
      } catch {
        return true;
      }
      continue;
    }
    const hasNodeSep = kind === "nodeid" && raw.includes("::");
    const targetRaw = kind === "nodeid" ? raw.split("::")[0]!.trim() : raw;
    if (!targetRaw) return true;
    const winRepo = isWindowsRepo(roots);
    const hasTrailingSep = kind === "nodeid" && (winRepo ? /[\\/]$/.test(targetRaw) : targetRaw.endsWith("/"));
    // Negated patterns, extglobs, malformed brackets/braces, or POSIX glob backslash escapes cannot be evaluated reliably: conservatively exclude.
    if (
      kind === "glob" &&
      (targetRaw.startsWith("!") || /[@+!*?]\(/.test(targetRaw) || hasMalformedGlob(targetRaw) || (!winRepo && targetRaw.includes("\\")))
    ) {
      return true;
    }
    const candidates = new Set<string>();
    const bases = ex.fromCwd
      ? (ex.cwdBase ? [ex.cwdBase] : undefined)
      : ex.bases?.length
        ? ex.bases
        : excludeBases?.length
          ? excludeBases
          : undefined;
    const relDirect = normalizePathInRepo(targetRaw, roots);
    if (bases) {
      let resolvedAny = false;
      for (const b of bases) {
        const relFromBase = normalizePathInRepo(targetRaw, roots, b);
        if (relFromBase !== undefined) {
          candidates.add(relFromBase);
          resolvedAny = true;
        }
      }
      const cmpRelDirect = winRepo && relDirect !== undefined ? relDirect.toLowerCase() : relDirect;
      if (
        !ex.fromCwd &&
        cmpRelDirect !== undefined &&
        bases.some((b) => {
          const cb = winRepo ? b.toLowerCase() : b;
          return !cb || cmpRelDirect === cb || cmpRelDirect.startsWith(`${cb}/`);
        })
      ) {
        candidates.add(relDirect!);
        resolvedAny = true;
      }
      if (!resolvedAny) return true;
    } else {
      if (relDirect === undefined) return true;
      candidates.add(relDirect);
    }
    const cmpFile = winRepo ? file.toLowerCase() : file;
    for (const rel of candidates) {
      const pat = rel.replace(/\/+$/, "");
      if (!pat) return true;
      const cmpPat = winRepo ? pat.toLowerCase() : pat;
      if (cmpFile === cmpPat || cmpFile.startsWith(`${cmpPat}/`)) return true;
      if (kind === "literal") continue;
      if (kind === "nodeid") {
        // Pytest `--deselect=test/test_b` matches partial node ID prefixes without `::`, while
        // `--deselect=test/unit/` preserves its trailing separator so `test/unitary/...` stays included (S66, S71, S111).
        if (!hasNodeSep && !hasTrailingSep && cmpFile.startsWith(cmpPat)) return true;
        continue;
      }
      if (kind === "fnmatch") {
        // Pytest `--ignore-glob` uses Python fnmatch against invocation-relative paths where `*` and `?` span `/` (S67, S70, S111).
        if (matchesFnmatch(file, pat, winRepo) || matchesFnmatch(file, `${pat}/*`, winRepo)) return true;
        continue;
      }
      try {
        if (matchesGlob(cmpFile, cmpPat) || matchesGlob(cmpFile, `${cmpPat}/**`)) return true;
        if (!cmpPat.includes("/") && (matchesGlob(cmpFile, `**/${cmpPat}`) || matchesGlob(cmpFile, `**/${cmpPat}/**`))) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

function collectExplicitRunnerScope(
  runner: RunnerKind,
  args: readonly ShellToken[],
  roots: readonly string[],
  initialRoot?: string,
  wrapperNarrowed = false,
  shellWinMode?: boolean,
  purpose: "report" | "comparison" = "report",
): CommandScope | undefined {
  const winShell = shellWinMode ?? isWindowsRepo(roots);
  // Any unquoted expansion or POSIX brace expansion in runner arguments can split into extra flags (such as
  // `--root ../other` or `--exclude ...`) or positional test files, so unconditionally withhold both exact and wildcard credit (S42, S165).
  if (args.some((tok) => tok.wordSplit || tok.braceExpanded)) {
    return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
  }
  const boolFlags = RUNNER_BOOL_FLAGS[runner];
  const valueFlags = RUNNER_VALUE_FLAGS[runner];
  const selectorFlags = RUNNER_SELECTOR_FLAGS[runner];
  const rawPositionals: ShellToken[] = [];
  const unknownFlagCandidates: ShellToken[] = [];
  const excluded: ExclusionPattern[] = [];
  let sawAmbiguous = wrapperNarrowed;
  let sawUncertainRoot = false;
  let sawDynamicOption = false;
  let rootOverride: string | undefined;
  let dirOverride: string | undefined;
  let sawRootFlag = false;
  let sawDirFlag = false;
  let consumedVitestRun = false;
  const pushExclude = (flag: string, rawVal: string, dynamic: boolean): void => {
    const isRegex = !dynamic && REGEX_EXCLUDE_FLAGS.has(flag);
    const kind: ExclusionKind = dynamic
      ? "glob"
      : isRegex
        ? "regex"
        : flag === "--deselect"
          ? "nodeid"
          : flag === "--ignore-glob"
            ? "fnmatch"
            : runner === "pytest" && flag === "--ignore"
              ? "literal"
              : "glob";
    const fromCwd = runner === "pytest" && (flag === "--ignore-glob" || flag === "--ignore");
    excluded.push({
      raw: dynamic ? "" : rawVal,
      regex: isRegex,
      kind,
      ...(fromCwd ? { fromCwd: true, cwdBase: initialRoot } : {}),
    });
  };
  const applyRootFlag = (rawVal: string | undefined, dynamic: boolean): void => {
    if (!rawVal || dynamic) {
      sawUncertainRoot = true;
      return;
    }
    const norm = normalizePathInRepo(rawVal, roots, initialRoot);
    if (norm === undefined || (sawRootFlag && rootOverride !== (norm || undefined))) {
      sawUncertainRoot = true;
      return;
    }
    sawRootFlag = true;
    rootOverride = norm || undefined;
  };
  const applyDirFlag = (rawVal: string | undefined, dynamic: boolean): void => {
    if (!rawVal || dynamic) {
      sawUncertainRoot = true;
      return;
    }
    // Vitest resolves `--dir` against the invocation directory (or initialRoot), independent of `--root`.
    const norm = normalizePathInRepo(rawVal, roots, initialRoot);
    if (norm === undefined || (sawDirFlag && dirOverride !== (norm || undefined))) {
      sawUncertainRoot = true;
      return;
    }
    sawDirFlag = true;
    dirOverride = norm || undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    const tokExp = tok.expanded || tok.wordSplit;
    const t = tok.text;
    if (!tokExp && t === "--") {
      rawPositionals.push(...args.slice(i + 1));
      break;
    }
    if (t.startsWith("-")) {
      const eq = t.indexOf("=");
      if (purpose === "comparison" && runner === "jest" && t === "--findRelatedTests") return undefined;
      if (eq !== -1) {
        const rawFlag = t.slice(0, eq);
        const flag = runner === "node" ? normalizeNodeFlag(rawFlag) : rawFlag;
        const val = t.slice(eq + 1);
        const isVitestIndexedExclude = runner === "vitest" && flag.startsWith("--exclude.");
        if (EXCLUDE_VALUE_FLAGS.has(flag) || isVitestIndexedExclude) {
          const isMalformedIndexed = isVitestIndexedExclude && !/^--exclude\.\d+$/.test(flag);
          pushExclude(isVitestIndexedExclude ? "--exclude" : flag, val, tokExp || Boolean(tok.globbed) || isMalformedIndexed);
        } else if (isRunnerRootFlag(runner, flag)) applyRootFlag(val, tokExp || Boolean(tok.globbed));
        else if (isRunnerDirFlag(runner, flag)) applyDirFlag(val, tokExp || Boolean(tok.globbed));
        else if ((tok.expanded && hasDynamicFlagName(rawFlag, winShell)) || Boolean(tok.globbed)) {
          sawDynamicOption = true;
        } else if (
          selectorFlags.has(flag) ||
          (!valueFlags.has(flag) && !boolFlags.has(flag) && !((flag === "--bail" || flag === "-b") && (runner === "vitest" || runner === "jest")))
        ) {
          sawAmbiguous = true;
        }
        continue;
      }
      if (tokExp || Boolean(tok.globbed)) {
        sawDynamicOption = true;
        continue;
      }
      // Decoded literal flags without runtime expansion (e.g. `--ig^nore` or `--ig\nore`) are parsed normally (S118).
      const normFlag = runner === "node" ? normalizeNodeFlag(t) : t;
      if ((normFlag === "--bail" || normFlag === "-b") && (runner === "vitest" || runner === "jest")) {
        if (i + 1 < args.length && !args[i + 1]!.expanded && !args[i + 1]!.wordSplit && /^\d+$/.test(args[i + 1]!.text)) i++;
        continue;
      }
      const isVitestIndexedExclude = runner === "vitest" && normFlag.startsWith("--exclude.");
      if (valueFlags.has(normFlag) || isVitestIndexedExclude) {
        const nextTok = args[i + 1];
        // Vitest (`cac`) treats a following option token (e.g. `--exclude.0 --exclude=test/a.test.ts` or
        // `--reporter --exclude=...`) as the next flag rather than this flag's value (S156).
        const nextIsOption = Boolean(
          nextTok && (runner === "vitest" ? nextTok.text.startsWith("-") && nextTok.text !== "-" : nextTok.text.startsWith("--")),
        );
        const valTok = nextIsOption ? undefined : args[++i];
        const valExp = Boolean(valTok && (valTok.expanded || valTok.wordSplit));
        const valGlob = Boolean(valTok?.globbed);
        if (EXCLUDE_VALUE_FLAGS.has(normFlag) || isVitestIndexedExclude) {
          const isMalformedIndexed = isVitestIndexedExclude && !/^--exclude\.\d+$/.test(normFlag);
          if (valTok !== undefined) {
            pushExclude(isVitestIndexedExclude ? "--exclude" : normFlag, valTok.text, valExp || valGlob || isMalformedIndexed);
          } else {
            pushExclude(isVitestIndexedExclude ? "--exclude" : normFlag, "", true);
          }
        } else if (isRunnerRootFlag(runner, normFlag)) applyRootFlag(valTok?.text, valExp || valGlob);
        else if (isRunnerDirFlag(runner, normFlag)) applyDirFlag(valTok?.text, valExp || valGlob);
        else if (valExp || valGlob) {
          // A separate expanded or glob/brace-expanded value token (`--outputFile "$OPT"`, `--outputFile {a,--exclude=...}`)
          // can expand at runtime into another option, which `cac`/`yargs`/`argparse` parse as a new flag (S161, S163, S166).
          sawDynamicOption = true;
        } else if (nextIsOption || selectorFlags.has(normFlag)) sawAmbiguous = true;
        continue;
      }
      if (boolFlags.has(normFlag)) {
        if (selectorFlags.has(normFlag)) sawAmbiguous = true;
        continue;
      }
      if (runner === "vitest" && t.startsWith("-r") && t.length > 2) {
        applyRootFlag(t.slice(2), tokExp || Boolean(tok.globbed));
        continue;
      }
      if (runner === "pytest" && (t.startsWith("-m") || t.startsWith("-k") || t.startsWith("-o") || t.startsWith("-c")) && t.length > 2) {
        sawAmbiguous = true;
        continue;
      }
      // Any unknown flag may be a standalone file/suite selector (e.g. `--lastFailed`, `--sinceLastRun`)
      // or take a following argument, so always withhold wildcard credit (S51). If followed by a non-flag
      // token, also consume it conservatively and verify it is neither an expanded option nor an out-of-repo
      // positional target (S93).
      sawAmbiguous = true;
      if (i + 1 < args.length && !args[i + 1]!.text.startsWith("-")) {
        const cand = args[i + 1]!;
        if (cand.expanded || Boolean(cand.globbed)) sawDynamicOption = true;
        else unknownFlagCandidates.push(cand);
        i++;
      }
      continue;
    }
    // A quoted expansion or unquoted brace expansion in option position (before `--`, not consumed as a known flag's value)
    // can expand into an entire option such as `--exclude=test/b.test.js` or `--root=../other` at runtime (S53, S163).
    if (tok.expanded || Boolean(tok.braceExpanded)) {
      sawDynamicOption = true;
      continue;
    }
    // Only the first positional can be a subcommand. Related-test selectors name product inputs.
    if (runner === "vitest" && !consumedVitestRun && rawPositionals.length === 0 && !tokExp) {
      if (purpose === "comparison" && t === "related") return undefined;
      if (t === "run") {
        consumedVitestRun = true;
        continue;
      }
    }
    rawPositionals.push(tok);
  }
  let effectiveRoot = initialRoot;
  const excludeBases: string[] = [];
  if (sawRootFlag && sawDirFlag) {
    // Combined `--root` and `--dir`: require `--dir` to stay inside `--root` (or vice versa); otherwise withhold credit.
    const r = rootOverride ?? "";
    const d = dirOverride ?? "";
    const dirInRoot = !r || d === r || d.startsWith(`${r}/`);
    if (!dirInRoot) {
      sawUncertainRoot = true;
    } else {
      effectiveRoot = d || r || undefined;
      if (d) excludeBases.push(d);
      if (r && r !== d) excludeBases.push(r);
    }
  } else if (sawDirFlag) {
    effectiveRoot = dirOverride;
    if (dirOverride) excludeBases.push(dirOverride);
  } else if (sawRootFlag) {
    effectiveRoot = rootOverride;
    if (rootOverride) excludeBases.push(rootOverride);
  } else if (initialRoot) {
    excludeBases.push(initialRoot);
  }
  // An out-of-repo/uncertain root override or option-position dynamic expansion withholds ALL covers credit (both wildcard and exact).
  if (sawUncertainRoot || sawDynamicOption) {
    return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
  }
  const files: string[] = [];
  let sawNonFilePositional = false;
  // Pytest resolves positional file targets against the invocation directory, not `--rootdir` (S73).
  const posBase = runner === "pytest" ? initialRoot : effectiveRoot;
  for (const cand of unknownFlagCandidates) {
    if (targetPathFor(runner, cand.text, roots, posBase) === undefined) {
      return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
    }
  }
  for (const pos of rawPositionals) {
    if (pos.expanded || pos.wordSplit || Boolean(pos.braceExpanded)) {
      // Expanded or brace-expanded positional targets (e.g. after `--`) cannot be verified for repo containment, so withhold exact credit too (S95, S163, S166).
      return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
    }
    // Check decoded literal paths (including backslash-escaped spaces like `../other\ path/...`) for containment (S94).
    const p = targetPathFor(runner, pos.text, roots, posBase);
    if (p === undefined) {
      // Positional target outside the repo (e.g. `node --test ../other/test/a.test.js`) withholds exact credit too (S91, S94).
      return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
    }
    if (!EXPLICIT_FILE_RE.test(p) || GLOB_META.test(p)) sawNonFilePositional = true;
    else files.push(p);
  }
  // Ambiguous selectors or positional filters that cannot be resolved to explicit repo files withhold wildcard credit.
  if (sawAmbiguous || sawNonFilePositional) return { scoped: new Set(), literalTargets: new Set(files), rootPrefix: effectiveRoot, excludeBases, excluded };
  if (files.length) return { scoped: new Set(files), rootPrefix: effectiveRoot, excludeBases, excluded };
  return excluded.length || effectiveRoot ? { rootPrefix: effectiveRoot, excludeBases, excluded } : undefined;
}

function exeName(token: string, winRepo = false): string {
  return basename(winRepo ? token.replace(/\\/g, "/") : token).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

type ParsedRunner =
  | { kind: "none" }
  | { kind: "uncertain"; withholdAll: boolean; skipRawFlagScan?: boolean; scriptFile?: string }
  | { kind: "chdir"; dir?: string }
  | { kind: "setenv"; envUpdates: ReadonlyMap<string, EnvVarEntry>; unsetKeys?: readonly string[] }
  | { kind: "scoped-root"; rootPrefix: string }
  | { kind: "script"; file: string }
  | { kind: "runner"; runner: RunnerKind; args: readonly ShellToken[]; wrapperRoot?: string; wrapperNarrowed?: boolean };

const KNOWN_RUNNERS = new Set<RunnerKind>(["vitest", "jest", "mocha", "pytest", "ava", "uvu"]);

function exeNameFromPackageSpec(raw: string, allowPackageVersion: boolean, winRepo = false): string {
  if (allowPackageVersion && !raw.includes("/") && !raw.includes("\\")) {
    // Package executors like `npm exec`, `npx`, `pnpx`, `bunx`, `pnpm dlx`, and `yarn dlx`
    // accept unscoped version-pinned specifiers such as `vitest@5.1.2` or `node@22` (S46, S50).
    const at = raw.indexOf("@");
    if (at > 0 && at < raw.length - 1) {
      return exeName(raw.slice(0, at), winRepo);
    }
  }
  return exeName(raw, winRepo);
}

function runnerNameFromToken(raw: string, allowPackageVersion: boolean, winRepo = false): RunnerKind | undefined {
  const direct = exeName(raw, winRepo);
  if (KNOWN_RUNNERS.has(direct as RunnerKind)) return direct as RunnerKind;
  if (allowPackageVersion) {
    const stripped = exeNameFromPackageSpec(raw, true, winRepo);
    if (KNOWN_RUNNERS.has(stripped as RunnerKind)) return stripped as RunnerKind;
  }
  return undefined;
}

/**
 * Scans an entire shell command string (across compound operators) for unquoted expansions
 * (`$VAR`, `$(...)`, `` `...` ``), multi-word double-quoted `"$@"`/`"${@..."`, or unclosed quotes.
 * Used to withhold exact covers credit when an inner or compound command can dynamically inject
 * exclusion or root-override flags (S49, S99).
 */
function hasUnquotedShellExpansion(text: string, winMode = false): boolean {
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (!winMode && ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return true;
      i = end + 1;
    } else if (ch === '"') {
      i++;
      let closed = false;
      while (i < text.length) {
        const dc = text[i]!;
        if (dc === "\\") {
          if (winMode) {
            let bs = 0;
            while (i + bs < text.length && text[i + bs] === "\\") bs++;
            if (text[i + bs] === '"') {
              i += bs % 2 === 1 ? bs + 1 : bs;
              continue;
            }
            i += bs;
            continue;
          }
          if (i + 1 >= text.length) return true;
          if (text[i + 1] === "\r" && text[i + 2] === "\n") {
            i += 3;
            continue;
          }
          i += 2;
          continue;
        }
        if (dc === '"') {
          closed = true;
          i++;
          break;
        }
        if (winMode && hasWinPercentExpansionAt(text, i)) {
          return true;
        }
        if (dc === "$") {
          const p1 = winMode ? i + 1 : skipLineContinuations(text, i + 1);
          const p2 = winMode ? p1 + 1 : skipLineContinuations(text, p1 + 1);
          if (text[p1] === "@" || (text[p1] === "{" && text[p2] === "@")) {
            return true;
          }
        }
        i++;
      }
      if (!closed) return true;
    } else if (winMode && ch === "^") {
      if (i + 1 >= text.length || text[i + 1] === "\n" || text[i + 1] === "\r") return true;
      if (hasWinPercentExpansionAt(text, i + 1)) return true;
      i += 2;
    } else if (ch === "\\") {
      if (winMode) {
        i++;
        continue;
      }
      if (i + 1 >= text.length) return true;
      if (text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 3;
        continue;
      }
      i += 2;
    } else if (ch === "$" || ch === "`" || (winMode && hasWinPercentExpansionAt(text, i))) {
      return true;
    } else {
      i++;
    }
  }
  return false;
}

const INTERP_BOOL_FLAGS: Record<string, ReadonlySet<string>> = {
  node: new Set([
    "--enable-source-maps",
    "--no-warnings",
    "--experimental-strip-types",
    "--no-experimental-strip-types",
    "--experimental-vm-modules",
    "--experimental-network-imports",
    "--experimental-detect-module",
    "--no-experimental-detect-module",
    "--experimental-permission",
    "--permission",
    "--trace-warnings",
    "--use-strict",
    "--trace-uncaught",
    "--trace-deprecation",
    "--preserve-symlinks",
    "--preserve-symlinks-main",
    "--pending-deprecation",
    "--throw-deprecation",
    "--no-deprecation",
    "--expose-gc",
    "--watch",
    "--check",
    "-c",
    "--inspect",
    "--inspect-brk",
    "--zero-fill-buffers",
    "--use-openssl-ca",
    "--use-bundled-ca",
  ]),
  tsx: new Set(["--watch", "--no-cache", "--enable-source-maps", "--no-warnings", "--preserve-symlinks"]),
  python: new Set(["-B", "-E", "-I", "-O", "-OO", "-P", "-S", "-s", "-u", "-v", "-q", "-i", "-b", "-bb", "-d", "-R", "-t", "-tt", "-x"]),
  python3: new Set(["-B", "-E", "-I", "-O", "-OO", "-P", "-S", "-s", "-u", "-v", "-q", "-i", "-b", "-bb", "-d", "-R", "-t", "-tt", "-x"]),
  sh: new Set(["-e", "-u", "-x", "-v", "-l", "-i", "-f", "-a", "-n", "--posix", "--login", "--noprofile", "--norc"]),
  bash: new Set(["-e", "-u", "-x", "-v", "-l", "-i", "-f", "-a", "-n", "--posix", "--login", "--noprofile", "--norc"]),
  zsh: new Set(["-e", "-u", "-x", "-v", "-l", "-i", "-f", "-a", "-n", "--login", "--no-rcs"]),
  ruby: new Set(["-w", "-W", "-v", "-d", "-s", "-T", "-t", "-c", "-n", "-p", "-a", "-l"]),
  perl: new Set(["-w", "-W", "-v", "-d", "-s", "-T", "-t", "-c", "-n", "-p", "-a", "-l"]),
};

const INTERP_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  node: new Set([
    "-r",
    "--require",
    "--import",
    "--loader",
    "--experimental-loader",
    "--conditions",
    "-C",
    "--env-file",
    "--env-file-if-exists",
    "--watch-path",
    "--cpu-prof-dir",
    "--heap-prof-dir",
    "--max-old-space-size",
    "--input-type",
    "--redirect-warnings",
    "--title",
    "--dns-result-order",
    "--unhandled-rejections",
    "--openssl-config",
  ]),
  tsx: new Set(["--tsconfig", "-r", "--require", "--import", "--env-file", "--conditions", "-C"]),
  python: new Set(["-W", "-X", "--check-hash-based-pycs"]),
  python3: new Set(["-W", "-X", "--check-hash-based-pycs"]),
  sh: new Set(["-o", "+o"]),
  bash: new Set(["-o", "+o"]),
  zsh: new Set(["-o", "+o"]),
  ruby: new Set(["-I", "-r", "-C"]),
  perl: new Set(["-I", "-M", "-m"]),
};

function parseScriptInterpreter(
  exe: string,
  restArgs: readonly ShellToken[],
  roots: readonly string[],
  wrapperRoot?: string,
  wrapperRootUncertain = false,
  wrapperNarrowed = false,
  depth = 0,
  inheritedEnv?: ReadonlyMap<string, EnvVarEntry>,
): ParsedRunner {
  if (wrapperRootUncertain) return { kind: "uncertain", withholdAll: true };
  const boolFlags = INTERP_BOOL_FLAGS[exe] ?? new Set<string>();
  const valueFlags = INTERP_VALUE_FLAGS[exe] ?? new Set<string>();
  let sawUnknownOpt = false;
  let sawShellDashC = false;
  let i = 0;
  // Scan interpreter options strictly BEFORE the script positional; once the script is reached,
  // every following token belongs to the script and is not parsed as an interpreter flag (S54).
  while (i < restArgs.length) {
    const tok = restArgs[i]!;
    const t = tok.text;
    if (tok.wordSplit || tok.expanded || tok.braceExpanded) {
      return { kind: "uncertain", withholdAll: true };
    }
    if (t === "--") {
      i++;
      break;
    }
    const isShellPlusOpt = (exe === "sh" || exe === "bash" || exe === "zsh") && t.startsWith("+") && t.length > 1;
    if (!t.startsWith("-") && !isShellPlusOpt) break;
    const normInterpFlag = exe === "node" ? normalizeNodeFlag(t) : t;
    if (exe === "node" && normInterpFlag === "--test") {
      return { kind: "runner", runner: "node", args: restArgs, wrapperRoot, wrapperNarrowed };
    }
    if ((exe === "python" || exe === "python3") && (t === "-m" || (t.startsWith("-m") && t.length > 2) || /^-[BEIOPSsUvqibdRtx]+m$/.test(t))) {
      const attached = t.startsWith("-m") && t.length > 2;
      const modTok = attached
        ? {
            text: t.slice(2),
            dynamic: tok.dynamic,
            expanded: tok.expanded,
            wordSplit: tok.wordSplit,
            globbed: tok.globbed,
            braceExpanded: tok.braceExpanded,
          }
        : restArgs[i + 1];
      const modArgs = restArgs.slice(attached ? i + 1 : i + 2);
      if (!modTok || modTok.wordSplit || modTok.expanded || modTok.globbed) return { kind: "uncertain", withholdAll: true };
      if (exeName(modTok.text, isWindowsRepo(roots)) === "pytest") {
        return { kind: "runner", runner: "pytest", args: modArgs, wrapperRoot, wrapperNarrowed };
      }
      // Unresolved `-m <module>` (e.g. `python3 -m test.test_a`) may run a single test module: always withhold wildcard credit (S59).
      return { kind: "uncertain", withholdAll: hasForwardedExcludeOrRoot(modArgs, roots, wrapperRoot) };
    }
    if ((exe === "sh" || exe === "bash" || exe === "zsh") && /^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      // POSIX shells accept further options after `-c` (e.g. `bash -c -e '...'`, `bash -c -o pipefail '...'`)
      // before the first positional command string, so record `-c` and continue option scanning (S62).
      sawShellDashC = true;
      i++;
      if (t.includes("o")) {
        const optVal = restArgs[i];
        if (optVal && (optVal.wordSplit || optVal.expanded || optVal.globbed)) return { kind: "uncertain", withholdAll: true };
        if (optVal !== undefined) i++;
      }
      continue;
    }
    if (
      ((exe === "node" || exe === "tsx") && (t === "-e" || t === "--eval" || t === "-p" || t === "--print")) ||
      ((exe === "python" || exe === "python3") && (t === "-c" || /^-[BEIOPSsUvqibdRtx]+c$/.test(t))) ||
      ((exe === "ruby" || exe === "perl") && (t === "-e" || t === "-E"))
    ) {
      const codeTok = restArgs[i + 1];
      const withholdAll = Boolean(codeTok && (codeTok.wordSplit || codeTok.expanded || codeTok.braceExpanded));
      return { kind: "uncertain", withholdAll };
    }
    if (t.includes("=")) {
      const rawFlag = t.slice(0, t.indexOf("="));
      const flag = exe === "node" ? normalizeNodeFlag(rawFlag) : rawFlag;
      if (exe === "ruby" && flag === "-C") return { kind: "uncertain", withholdAll: true };
      if (!valueFlags.has(flag) && !boolFlags.has(flag)) sawUnknownOpt = true;
      i++;
      continue;
    }
    if (valueFlags.has(normInterpFlag)) {
      const valTok = restArgs[i + 1];
      if (valTok && (valTok.wordSplit || valTok.expanded || valTok.globbed)) return { kind: "uncertain", withholdAll: true };
      if (exe === "ruby" && t === "-C") return { kind: "uncertain", withholdAll: true };
      i += valTok !== undefined ? 2 : 1;
      continue;
    }
    if (boolFlags.has(normInterpFlag)) {
      i++;
      continue;
    }
    if (
      ((exe === "python" || exe === "python3") && /^-[BEIOPSsUvqibdRtx]+$/.test(t)) ||
      ((exe === "sh" || exe === "bash" || exe === "zsh") && /^[-+][euvxliabfhmnC]+$/.test(t))
    ) {
      i++;
      continue;
    }
    // Unknown interpreter option before the script: withhold wildcard credit. Because flag arity is
    // unknown, a following non-flag token may be the script itself, so reject out-of-repo or expanded
    // candidates before consuming them (S60).
    sawUnknownOpt = true;
    i++;
    if (i < restArgs.length && !restArgs[i]!.text.startsWith("-")) {
      const cand = restArgs[i]!;
      if (cand.wordSplit || cand.expanded || normalizePathInRepo(cand.text, roots, wrapperRoot) === undefined) {
        return { kind: "uncertain", withholdAll: true };
      }
      i++;
    }
  }
  const scriptTok = restArgs[i];
  if (sawShellDashC) {
    const extraPos = restArgs.slice(i + 1);
    let withholdAll =
      depth >= 6 ||
      sawUnknownOpt ||
      !scriptTok ||
      scriptTok.expanded ||
      scriptTok.wordSplit ||
      hasUnquotedShellExpansion(scriptTok.text) ||
      /(?:^|[;&|\s])eval(?:\s|$)/.test(scriptTok.text) ||
      extraPos.some((et) => et.expanded || et.wordSplit) ||
      restArgs.slice(0, i + 1).some((rt) => rt.wordSplit) ||
      RAW_EXCLUDE_OR_ROOT_FLAG.test(scriptTok.text);
    if (!withholdAll && scriptTok) {
      // Nested POSIX shell (`sh`/`bash`/`zsh -c`) always uses POSIX tokenization while retaining repo filesystem rules,
      // the effective wrapper working directory, and inherited environment (S114, S140).
      const innerScope = explicitCommandScope(scriptTok.text, roots, depth + 1, false, wrapperRoot, inheritedEnv);
      if (innerScope?.excluded.length) withholdAll = true;
    }
    // `scriptTok.text` was already inspected above (and via `explicitCommandScope`); skip the outer raw flag scan
    // so unused positional arguments after `sh -c '...'` (e.g. `$1`/`$2`) do not trigger false rejections (S137).
    return { kind: "uncertain", withholdAll, skipRawFlagScan: true };
  }
  if (!scriptTok) {
    return { kind: "uncertain", withholdAll: false };
  }
  if (scriptTok.wordSplit || scriptTok.expanded || scriptTok.globbed) {
    return { kind: "uncertain", withholdAll: true };
  }
  const p = normalizePathInRepo(scriptTok.text, roots, wrapperRoot);
  if (p === undefined) {
    return { kind: "uncertain", withholdAll: true };
  }
  // Inspect arguments passed AFTER the script path (e.g. `node node_modules/vitest/vitest.mjs run --exclude ...`)
  // so exclusion/root flags or external targets cannot hide behind script execution (S145).
  const scriptArgs = restArgs.slice(i + 1);
  if (hasForwardedExcludeOrRoot(scriptArgs, roots, wrapperRoot) || scriptArgs.some((at) => RAW_EXCLUDE_OR_ROOT_FLAG.test(at.text))) {
    // Forwarded flags obscure test discovery without changing the interpreter's entry point.
    return { kind: "uncertain", withholdAll: true, scriptFile: sawUnknownOpt ? undefined : p };
  }
  if (sawUnknownOpt || wrapperNarrowed) {
    return { kind: "uncertain", withholdAll: false };
  }
  if (EXPLICIT_FILE_RE.test(p) && !GLOB_META.test(p)) {
    return { kind: "script", file: p };
  }
  // Extensionless interpreter inputs can change the comparison without proving test scope.
  return { kind: "uncertain", withholdAll: false, scriptFile: p };
}

function hasForwardedExcludeOrRoot(forwarded: readonly ShellToken[], roots: readonly string[], relBase?: string): boolean {
  for (const tok of forwarded) {
    if (tok.wordSplit || tok.expanded || tok.braceExpanded) return true;
    const t = tok.text;
    if (!t.startsWith("-")) {
      // Forwarded positional targets outside the repo (e.g. `npm test -- -- ../other/test/a.test.js`) withhold exact credit too (S98).
      if (normalizePathInRepo(t, roots, relBase) === undefined) return true;
      continue;
    }
    const eq = t.indexOf("=");
    const flag = eq !== -1 ? t.slice(0, eq) : t;
    if (
      isExcludeValueFlag(flag) ||
      flag === "--root" ||
      flag === "-r" ||
      flag === "--rootDir" ||
      flag === "--root-dir" ||
      flag === "--rootdir" ||
      flag === "--dir" ||
      flag === "--directory" ||
      flag === "--cwd" ||
      flag === "--prefix" ||
      flag === "-C"
    ) {
      return true;
    }
    if (eq !== -1 && normalizePathInRepo(t.slice(eq + 1), roots, relBase) === undefined) {
      return true;
    }
  }
  return false;
}

/**
 * Shared command-prefix analyzer recognizing leading env assignments, `env` options, script interpreters,
 * `npm exec`/`npm test`/`npm run`, `npx`/`pnpx`/`bunx`/`pnpm`/`yarn` wrappers (including version-pinned
 * packages, `--` separators, script argument forwarding, and root/filter flags), and test runners.
 * Used across both simple and multi-segment compound/redirected commands (S43, S44, S46, S48, S50, S52, S54).
 */
function parseRunnerInvocation(
  rawTokens: readonly ShellToken[],
  roots: readonly string[],
  depth = 0,
  initialRoot?: string,
  inheritedEnv?: ReadonlyMap<string, EnvVarEntry>,
  shellWinMode?: boolean,
): ParsedRunner {
  const winRepo = isWindowsRepo(roots);
  const winShell = shellWinMode ?? winRepo;
  // Unquoted POSIX brace expansions (`{pytest,--ignore=...}`, `{vitest,run,...}`, `--outputFile {a,b}`)
  // expand into arbitrary command, flag, module, or env tokens before execution (S165, S166).
  if (rawTokens.some((t) => t.braceExpanded)) return { kind: "uncertain", withholdAll: true };
  const envStripped = stripLeadingEnvTokens(rawTokens, winRepo, inheritedEnv, winShell);
  if (envStripped.uncertain) return { kind: "uncertain", withholdAll: true };
  const tokens = envStripped.rest;
  // Also collect exported/set test-runner env vars from shell builtins (`export`, `declare`, `typeset`, `set`, `unset`, etc.)
  // additively so preceding segments cannot smuggle exclusions and trailing positional arguments never overwrite
  // inherited environment restrictions (S127, S128, S130, S148).
  const firstBuiltin = tokens[0] && !tokens[0].expanded && !tokens[0].wordSplit ? exeName(tokens[0].text, winRepo) : undefined;
  const isEnvSettingBuiltin = Boolean(firstBuiltin && ENV_SETTING_BUILTINS.has(firstBuiltin));
  const extraEnvChecks: Array<{ key: string; entry: EnvVarEntry }> = [];
  const builtinUnsetKeys: string[] = [];
  let exportUnset = false;
  let declareHasExport = false;
  let unsupportedBuiltinFlag = false;
  if (isEnvSettingBuiltin) {
    let sawBuiltinDashDash = false;
    for (let bi = 1; bi < tokens.length; bi++) {
      const btok = tokens[bi]!;
      if (btok.expanded || btok.wordSplit || btok.globbed) return { kind: "uncertain", withholdAll: true };
      if (!sawBuiltinDashDash && btok.text === "--") {
        sawBuiltinDashDash = true;
        continue;
      }
      if (firstBuiltin === "set" && winShell && !sawBuiltinDashDash && /^\/[a-z]/i.test(btok.text)) {
        unsupportedBuiltinFlag = true;
        continue;
      }
      if (
        !sawBuiltinDashDash &&
        (btok.text.startsWith("-") || ((firstBuiltin === "declare" || firstBuiltin === "typeset") && btok.text.startsWith("+")))
      ) {
        if (firstBuiltin === "export") {
          if (btok.text === "-n") exportUnset = true;
          else if (btok.text !== "-p") unsupportedBuiltinFlag = true;
        } else if (firstBuiltin === "declare" || firstBuiltin === "typeset") {
          if (/^-[xg]+$/.test(btok.text)) {
            if (btok.text.includes("x")) declareHasExport = true;
          } else {
            unsupportedBuiltinFlag = true;
          }
        } else if (firstBuiltin === "set" && !winShell) {
          if (btok.text === "-a" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(btok.text)) unsupportedBuiltinFlag = true;
        }
        continue;
      }
      const assign = parseEnvAssign(btok, winShell);
      if (assign) {
        if (firstBuiltin === "set" && bi + 1 < tokens.length) {
          const restSet = tokens.slice(bi + 1);
          const restDyn = restSet.some((rt) => rt.expanded || rt.wordSplit);
          extraEnvChecks.push({
            key: assign.key,
            entry: {
              val: [assign.val, ...restSet.map((rt) => rt.text)].join(" "),
              dynamic: assign.dynamic || restDyn,
            },
          });
          break;
        }
        extraEnvChecks.push({ key: assign.key, entry: { val: assign.val, dynamic: assign.dynamic } });
      } else {
        const watchedAlias = watchedEnvAlias(btok.text, winRepo, winShell);
        if (watchedAlias) {
          const storeKey = winShell ? watchedAlias : btok.text;
          // `export -n CDPATH` unexports `CDPATH` for child processes while retaining the shell-local variable
          // used by `cd` in the current shell, so never treat `export -n CDPATH` as clearing `CDPATH` (S159).
          if (firstBuiltin === "export" && exportUnset && watchedAlias !== "CDPATH") {
            builtinUnsetKeys.push(storeKey);
          } else {
            extraEnvChecks.push({ key: storeKey, entry: { val: "", dynamic: true } });
          }
        }
      }
    }
  }
  // Non-empty `PYTEST_ADDOPTS` (or dynamic/selector `NODE_OPTIONS`, `UV_ENV_FILE`, `UV_WORKING_DIR`)
  // injects test selectors or exclusions via env, including in standalone assignment or `export` segments (S72, S74, S126, S127, S170).
  let envNarrowed = false;
  let envWithholdAll = false;
  const checkWatchedEnv = (rawKey: string, entry: EnvVarEntry, enforceUvDir: boolean): void => {
    const key = watchedEnvAlias(rawKey, winRepo, winShell);
    if (!key) return;
    if (key === "PYTEST_ADDOPTS" && (entry.dynamic || entry.val.trim().length > 0)) {
      envNarrowed = true;
      const parsedPytest = tokenizeCommand(entry.val, winRepo);
      if (
        entry.dynamic ||
        parsedPytest.malformed ||
        parsedPytest.hasOperators ||
        RAW_EXCLUDE_OR_ROOT_FLAG.test(entry.val) ||
        hasUnquotedShellExpansion(entry.val, winRepo) ||
        parsedPytest.segments.some((seg) => hasForwardedExcludeOrRoot(seg, roots, initialRoot))
      ) {
        envWithholdAll = true;
      }
    } else if (key === "NODE_OPTIONS" && (entry.dynamic || entry.val.trim().length > 0)) {
      if (entry.dynamic) {
        envNarrowed = true;
        envWithholdAll = true;
      } else {
        const parsedNodeOpts = tokenizeCommand(entry.val, winRepo);
        if (parsedNodeOpts.malformed || parsedNodeOpts.hasOperators) {
          envNarrowed = true;
          envWithholdAll = true;
        } else {
          for (const seg of parsedNodeOpts.segments) {
            for (const tok of seg) {
              const rawFlag = tok.text.includes("=") ? tok.text.slice(0, tok.text.indexOf("=")) : tok.text;
              if (RUNNER_SELECTOR_FLAGS.node.has(normalizeNodeFlag(rawFlag))) envNarrowed = true;
            }
          }
        }
      }
    } else if (key === "UV_ENV_FILE" && (entry.dynamic || entry.val.trim().length > 0)) {
      envNarrowed = true;
      if (entry.dynamic) envWithholdAll = true;
    } else if (key === "UV_WORKING_DIR" && enforceUvDir) {
      if (entry.dynamic || (entry.val.trim().length > 0 && normalizePathInRepo(entry.val, roots, initialRoot) === undefined)) {
        envWithholdAll = true;
      }
    }
  };
  // Enforce `UV_WORKING_DIR` containment/dynamic checks for every non-uv invocation (including nested `sh -c`/`bash -c`),
  // while `uv`/`uvx` evaluates it below so explicit `--directory` can still override an in-repo default (S86, S129).
  const enforceUvDir = firstBuiltin !== "uv" && firstBuiltin !== "uvx";
  for (const [key, entry] of envStripped.envVars) checkWatchedEnv(key, entry, enforceUvDir);
  for (const { key, entry } of extraEnvChecks) checkWatchedEnv(key, entry, true);
  if (envWithholdAll) return { kind: "uncertain", withholdAll: true };
  // In POSIX `sh` / Dash, variable assignments preceding a special builtin (`:`, `export`, `readonly`, `set`, `unset`, etc.)
  // persist in the shell afterward (e.g. `CDPATH=src export FOO=bar && cd core`), so treat watched prefix assignments
  // before any POSIX special builtin conservatively (S160).
  const hasOwnWatchedAssign = [...envStripped.ownKeys].some((k) => watchedEnvAlias(k, winRepo, winShell) !== undefined);
  if (!winShell && firstBuiltin && POSIX_SPECIAL_BUILTINS.has(firstBuiltin) && hasOwnWatchedAssign) {
    return { kind: "uncertain", withholdAll: true };
  }
  if (firstBuiltin === "unset") {
    if (envStripped.sawControlKeyword || hasOwnWatchedAssign) {
      return { kind: "uncertain", withholdAll: true };
    }
    const unsetKeys: string[] = [];
    let sawDashDash = false;
    let funcsOnly = false;
    for (let bi = 1; bi < tokens.length; bi++) {
      const btok = tokens[bi]!;
      if (btok.expanded || btok.wordSplit || btok.globbed) return { kind: "uncertain", withholdAll: true };
      if (!sawDashDash && btok.text === "--") {
        sawDashDash = true;
        continue;
      }
      if (!sawDashDash && btok.text.startsWith("-")) {
        if (btok.text === "-v") continue;
        if (btok.text === "-f") {
          funcsOnly = true;
          continue;
        }
        return { kind: "uncertain", withholdAll: true };
      }
      if (!funcsOnly) {
        const upperKey = btok.text.toUpperCase();
        unsetKeys.push(winShell && WATCHED_ENV_VARS.has(upperKey) ? upperKey : btok.text);
      }
    }
    return unsetKeys.length ? { kind: "setenv", envUpdates: new Map(), unsetKeys } : { kind: "none" };
  }
  if (isEnvSettingBuiltin) {
    const definitelyExports =
      !unsupportedBuiltinFlag &&
      ((firstBuiltin === "export" && !exportUnset) ||
        ((firstBuiltin === "declare" || firstBuiltin === "typeset") && declareHasExport) ||
        (firstBuiltin === "set" && winShell));
    const envUpdates = new Map<string, EnvVarEntry>();
    const unsetKeys = [...builtinUnsetKeys];
    let touchedWatched = unsetKeys.length > 0;
    for (const { key, entry } of extraEnvChecks) {
      const alias = watchedEnvAlias(key, winRepo, winShell);
      if (!alias) continue;
      touchedWatched = true;
      if (firstBuiltin === "export" && exportUnset && !unsupportedBuiltinFlag) {
        if (alias === "CDPATH") {
          // Bare `export -n CDPATH` already produces a dynamic entry above, while `export -n CDPATH=` clears CDPATH (S159, S164).
          envUpdates.set(key, entry);
        } else {
          unsetKeys.push(key);
        }
        continue;
      }
      if (!definitelyExports) return { kind: "uncertain", withholdAll: true };
      if (winShell && firstBuiltin === "set" && !entry.dynamic && entry.val === "") {
        unsetKeys.push(key);
      } else {
        envUpdates.set(key, entry);
      }
    }
    if (touchedWatched && envStripped.sawControlKeyword) {
      return { kind: "uncertain", withholdAll: true };
    }
    return { kind: "setenv", envUpdates, ...(unsetKeys.length ? { unsetKeys } : {}) };
  }
  if (!tokens.length) {
    // A standalone shell assignment (`UV_WORKING_DIR=pkg; ...` or `CDPATH=src; ...` without `export`) has ambiguous
    // visibility across subsequent segments, so withhold credit when it assigns a watched variable (S148, S153, S170).
    for (const ownKey of envStripped.ownKeys) {
      const alias = watchedEnvAlias(ownKey, winRepo, winShell);
      if (!alias) continue;
      const entry = envStripped.envVars.get(ownKey);
      if (entry && (entry.dynamic || (alias === "CDPATH" ? entry.val.length > 0 : entry.val.trim().length > 0))) {
        return { kind: "uncertain", withholdAll: true };
      }
    }
    return initialRoot ? { kind: "scoped-root", rootPrefix: initialRoot } : { kind: "none" };
  }
  // Decoded literal executable names without runtime expansion (e.g. `p^ytest`, `p\ytest`) are inspected normally (S119).
  if (tokens[0]!.expanded || tokens[0]!.wordSplit || tokens[0]!.globbed) {
    return { kind: "uncertain", withholdAll: true };
  }
  const rawExe = tokens[0]!.text;
  const exe = exeName(rawExe, winRepo);
  if (exe === "cd" || exe === "pushd" || (winShell && exe === "chdir")) {
    if (envStripped.sawControlKeyword) return { kind: "uncertain", withholdAll: true };
    let di = 1;
    let sawDashDash = false;
    while (di < tokens.length) {
      const dt = tokens[di]!;
      if (dt.expanded || dt.wordSplit || dt.globbed) return { kind: "uncertain", withholdAll: true };
      if (dt.text === "--") {
        sawDashDash = true;
        di++;
        break;
      }
      if (exe === "cd" && /^-[LPe@]+$/.test(dt.text)) {
        di++;
        continue;
      }
      if (winShell && (exe === "cd" || exe === "chdir") && dt.text.toLowerCase() === "/d") {
        di++;
        continue;
      }
      break;
    }
    const dirTok = tokens[di];
    if (
      !dirTok ||
      di + 1 < tokens.length ||
      dirTok.expanded ||
      dirTok.wordSplit ||
      dirTok.globbed ||
      (winShell && /[*?]/.test(dirTok.text)) ||
      dirTok.text === "-" ||
      (!sawDashDash &&
        (dirTok.text.startsWith("-") ||
          (exe === "pushd" && dirTok.text.startsWith("+")) ||
          (exe !== "pushd" && /^\+\d+$/.test(dirTok.text))))
    ) {
      return { kind: "uncertain", withholdAll: true };
    }
    // Non-empty `CDPATH` redirects relative directory lookups in POSIX shells (S153, S166).
    const cdpathEntry = envStripped.envVars.get("CDPATH");
    if (
      !winShell &&
      cdpathEntry &&
      (cdpathEntry.dynamic || cdpathEntry.val.length > 0) &&
      !dirTok.text.startsWith("/") &&
      dirTok.text !== "." &&
      dirTok.text !== ".." &&
      !dirTok.text.startsWith("./") &&
      !dirTok.text.startsWith("../")
    ) {
      return { kind: "uncertain", withholdAll: true };
    }
    const nextDir = normalizePathInRepo(dirTok.text, roots, initialRoot);
    if (nextDir === undefined) {
      return { kind: "uncertain", withholdAll: true };
    }
    // Report the updated in-repo directory so subsequent compound segments resolve relative paths accurately (S143, S147, S152, S154).
    return { kind: "chdir", dir: nextDir || undefined };
  }
  if (exe === "popd") {
    return { kind: "uncertain", withholdAll: true };
  }
  const directInterp = canonicalInterpreter(exe);
  if (directInterp) {
    return parseScriptInterpreter(directInterp, tokens.slice(1), roots, initialRoot, false, envNarrowed, depth, envStripped.envVars);
  }
  let idx = 0;
  let wrapperRoot: string | undefined = initialRoot;
  let sawWrapperRoot = false;
  let wrapperRootUncertain = false;
  let wrapperNarrowed = envNarrowed;
  let inPackageWrapper = false;
  let allowPackageVersion = false;
  let sawWrapperDashDash = false;
  let uvScript = false;
  const applyWrapperRoot = (rawVal: string | undefined, dynamic: boolean): void => {
    if (!rawVal || dynamic) {
      wrapperRootUncertain = true;
      return;
    }
    const norm = normalizePathInRepo(rawVal, roots, initialRoot);
    if (norm === undefined || (sawWrapperRoot && wrapperRoot !== (norm || undefined))) {
      wrapperRootUncertain = true;
      return;
    }
    sawWrapperRoot = true;
    wrapperRoot = norm || undefined;
  };
  const consumeNpmFlags = (allowDashDash: boolean): "ok" | "dash-dash" | "uncertain-all" => {
    while (idx < tokens.length && tokens[idx]!.text.startsWith("-")) {
      const flagTok = tokens[idx]!;
      if (flagTok.wordSplit || Boolean(flagTok.globbed)) return "uncertain-all";
      const flagExp = flagTok.expanded || flagTok.wordSplit;
      const flag = flagTok.text;
      if (!flagExp && flag === "--") {
        if (!allowDashDash) return "ok";
        idx++;
        sawWrapperDashDash = true;
        return "dash-dash";
      }
      const eq = flag.indexOf("=");
      const name = eq !== -1 ? flag.slice(0, eq) : flag;
      if (flagTok.expanded && (eq === -1 || hasDynamicFlagName(name, winShell))) return "uncertain-all";
      idx++;
      if (allowDashDash && (name === "-c" || name === "--call")) return "uncertain-all";
      if (eq !== -1) {
        if (NPM_EXEC_ROOT_FLAGS.has(name)) applyWrapperRoot(flag.slice(eq + 1), flagExp || Boolean(flagTok.globbed));
      } else if (!flagExp && NPM_EXEC_VALUE_FLAGS.has(flag) && idx < tokens.length) {
        const valTok = tokens[idx++]!;
        if (valTok.wordSplit || valTok.expanded || Boolean(valTok.globbed)) return "uncertain-all";
        if (NPM_EXEC_ROOT_FLAGS.has(flag)) applyWrapperRoot(valTok.text, valTok.expanded || valTok.wordSplit || Boolean(valTok.globbed));
      }
    }
    return "ok";
  };
  if (exe === "npm") {
    idx = 1;
    if (consumeNpmFlags(false) === "uncertain-all") return { kind: "uncertain", withholdAll: true };
    const sub = tokens[idx];
    if (!sub) {
      if (wrapperRootUncertain) return { kind: "uncertain", withholdAll: true };
      return wrapperRoot ? { kind: "scoped-root", rootPrefix: wrapperRoot } : { kind: "none" };
    }
    if (sub.expanded || sub.wordSplit || sub.globbed) {
      // An expanded npm subcommand (e.g. `npm "$SUB" -- "$FILTER"`) can select `test`/`exec` dynamically (S58).
      return { kind: "uncertain", withholdAll: true };
    }
    if (sub.text === "exec" || sub.text === "x") {
      inPackageWrapper = true;
      allowPackageVersion = true;
      idx++;
      if (consumeNpmFlags(true) === "uncertain-all") return { kind: "uncertain", withholdAll: true };
    } else if (
      sub.text === "test" ||
      sub.text === "t" ||
      sub.text === "tst" ||
      sub.text === "run" ||
      sub.text === "run-script" ||
      sub.text === "rum" ||
      sub.text === "urn"
    ) {
      idx++;
      if (sub.text === "run" || sub.text === "run-script" || sub.text === "rum" || sub.text === "urn") {
        if (consumeNpmFlags(false) === "uncertain-all") return { kind: "uncertain", withholdAll: true };
        if (idx < tokens.length && !tokens[idx]!.text.startsWith("-")) {
          if (tokens[idx]!.wordSplit || tokens[idx]!.expanded) return { kind: "uncertain", withholdAll: true };
          idx++;
        }
      }
      const extraArgs: ShellToken[] = [];
      let forwarded: ShellToken[] = [];
      while (idx < tokens.length) {
        const st = consumeNpmFlags(true);
        if (st === "uncertain-all") return { kind: "uncertain", withholdAll: true };
        if (st === "dash-dash") {
          forwarded = tokens.slice(idx);
          break;
        }
        if (idx < tokens.length) {
          const posTok = tokens[idx++]!;
          if (posTok.wordSplit) return { kind: "uncertain", withholdAll: true };
          extraArgs.push(posTok);
        }
      }
      const allForwarded = [...extraArgs, ...forwarded];
      if (wrapperRootUncertain || hasForwardedExcludeOrRoot(allForwarded, roots, wrapperRoot)) {
        return { kind: "uncertain", withholdAll: true };
      }
      if (wrapperNarrowed || allForwarded.length > 0) {
        return { kind: "uncertain", withholdAll: false };
      }
      return wrapperRoot ? { kind: "scoped-root", rootPrefix: wrapperRoot } : { kind: "none" };
    } else {
      const tail = tokens.slice(idx + 1);
      if (wrapperRootUncertain || hasForwardedExcludeOrRoot(tail, roots, wrapperRoot)) return { kind: "uncertain", withholdAll: true };
      if (tail.length > 0) return { kind: "uncertain", withholdAll: false };
      return wrapperRoot ? { kind: "scoped-root", rootPrefix: wrapperRoot } : { kind: "none" };
    }
  } else if (exe === "npx" || exe === "pnpx" || exe === "bunx" || exe === "pnpm" || exe === "yarn") {
    inPackageWrapper = true;
    allowPackageVersion = true;
    idx = 1;
    const consumeWrapperFlags = (): "ok" | "dash-dash" | "uncertain-all" => {
      while (idx < tokens.length && tokens[idx]!.text.startsWith("-")) {
        const flagTok = tokens[idx]!;
        if (flagTok.wordSplit || Boolean(flagTok.globbed)) return "uncertain-all";
        const flagExp = flagTok.expanded || flagTok.wordSplit;
        const flag = flagTok.text;
        const eq = flag.indexOf("=");
        const name = eq !== -1 ? flag.slice(0, eq) : flag;
        if (flagTok.expanded && (eq === -1 || hasDynamicFlagName(name, winShell))) return "uncertain-all";
        idx++;
        if (!flagExp && flag === "--") {
          sawWrapperDashDash = true;
          return "dash-dash";
        }
        if (name === "-c" || name === "--call") return "uncertain-all";
        if (name === "--filter" || name === "-F") {
          wrapperNarrowed = true;
          if (eq === -1 && !flagExp && idx < tokens.length) {
            const valTok = tokens[idx++]!;
            if (valTok.wordSplit || valTok.expanded || Boolean(valTok.globbed)) return "uncertain-all";
          }
          continue;
        }
        if (eq !== -1) {
          if (WRAPPER_ROOT_FLAGS.has(name)) applyWrapperRoot(flag.slice(eq + 1), flagExp || Boolean(flagTok.globbed));
        } else if (!flagExp && WRAPPER_VALUE_FLAGS.has(flag) && idx < tokens.length) {
          const valTok = tokens[idx++]!;
          if (valTok.wordSplit || valTok.expanded || Boolean(valTok.globbed)) return "uncertain-all";
          if (WRAPPER_ROOT_FLAGS.has(flag)) applyWrapperRoot(valTok.text, valTok.expanded || valTok.wordSplit || Boolean(valTok.globbed));
        }
      }
      return "ok";
    };
    const firstFlags = consumeWrapperFlags();
    if (firstFlags === "uncertain-all") return { kind: "uncertain", withholdAll: true };
    if (firstFlags !== "dash-dash" && exe === "yarn" && tokens[idx] && !tokens[idx]!.expanded && !tokens[idx]!.wordSplit && tokens[idx]!.text === "workspace") {
      wrapperNarrowed = true;
      idx++;
      if (idx < tokens.length) {
        if (tokens[idx]!.wordSplit || tokens[idx]!.expanded) return { kind: "uncertain", withholdAll: true };
        idx++;
      }
      if (consumeWrapperFlags() === "uncertain-all") return { kind: "uncertain", withholdAll: true };
    }
    if (firstFlags !== "dash-dash" && (exe === "pnpm" || exe === "yarn") && tokens[idx] && !tokens[idx]!.expanded && !tokens[idx]!.wordSplit) {
      const sub = tokens[idx]!.text;
      if (sub === "exec" || sub === "dlx") {
        idx++;
        if (consumeWrapperFlags() === "uncertain-all") return { kind: "uncertain", withholdAll: true };
      } else if (sub === "run" || sub === "run-script" || sub === "test" || sub === "t") {
        idx++;
        if (sub === "run" || sub === "run-script") {
          if (consumeWrapperFlags() === "uncertain-all") return { kind: "uncertain", withholdAll: true };
          if (idx < tokens.length && !tokens[idx]!.text.startsWith("-")) {
            if (tokens[idx]!.wordSplit || tokens[idx]!.expanded) return { kind: "uncertain", withholdAll: true };
            idx++;
          }
        }
        const rest = tokens.slice(idx);
        const forwarded = rest[0] && !rest[0].expanded && !rest[0].wordSplit && rest[0].text === "--" ? rest.slice(1) : rest;
        if (wrapperRootUncertain || hasForwardedExcludeOrRoot(forwarded, roots, wrapperRoot)) {
          return { kind: "uncertain", withholdAll: true };
        }
        if (wrapperNarrowed || forwarded.length > 0) {
          return { kind: "uncertain", withholdAll: false };
        }
        return wrapperRoot ? { kind: "scoped-root", rootPrefix: wrapperRoot } : { kind: "none" };
      }
    }
    if (!sawWrapperDashDash && tokens[idx] && !tokens[idx]!.expanded && !tokens[idx]!.wordSplit && tokens[idx]!.text === "--") {
      sawWrapperDashDash = true;
      idx++;
    }
  } else if (exe === "uv" || exe === "uvx" || exe === "poetry" || exe === "pipenv" || exe === "pdm") {
    // Python environment wrappers (`uv run`, `uvx`, `poetry run`, `pipenv run`, `pdm run`) (S76, S86, S87).
    idx = 1;
    let uvModule = false;
    // `UV_WORKING_DIR` sets uv's default working directory unless overridden by an explicit `--directory` flag (S86, S142).
    let uvEnvDir: string | undefined;
    let hasUvEnvDir = false;
    let uvEnvDirUncertain = false;
    if (exe === "uv" || exe === "uvx") {
      const envDirEntries: EnvVarEntry[] = [];
      for (const [k, v] of envStripped.envVars) {
        if (watchedEnvAlias(k, winRepo, winShell) === "UV_WORKING_DIR" && (v.dynamic || v.val.trim().length > 0)) {
          envDirEntries.push(v);
        }
      }
      if (envDirEntries.length > 1) {
        uvEnvDirUncertain = true;
      } else if (envDirEntries.length === 1) {
        const envDir = envDirEntries[0]!;
        if (envDir.dynamic) {
          uvEnvDirUncertain = true;
        } else {
          const norm = normalizePathInRepo(envDir.val, roots, initialRoot);
          if (norm === undefined) uvEnvDirUncertain = true;
          else {
            hasUvEnvDir = true;
            uvEnvDir = norm || undefined;
          }
        }
      }
    }
    const consumePyWrapperFlags = (allowDashDash: boolean, allowModule: boolean): "ok" | "dash-dash" | "uncertain-all" => {
      while (idx < tokens.length && tokens[idx]!.text.startsWith("-")) {
        const flagTok = tokens[idx]!;
        if (flagTok.wordSplit || Boolean(flagTok.globbed)) return "uncertain-all";
        const flagExp = flagTok.expanded || flagTok.wordSplit;
        const flag = flagTok.text;
        if (!flagExp && flag === "--") {
          if (!allowDashDash) return "ok";
          idx++;
          sawWrapperDashDash = true;
          return "dash-dash";
        }
        const eq = flag.indexOf("=");
        const name = eq !== -1 ? flag.slice(0, eq) : flag;
        if (flagTok.expanded && (eq === -1 || hasDynamicFlagName(name, winShell))) return "uncertain-all";
        idx++;
        if (allowModule && !flagExp && (flag === "-m" || flag === "--module")) {
          uvModule = true;
          continue;
        }
        if (allowModule && !flagExp && (flag === "-s" || flag === "--script")) {
          uvScript = true;
          continue;
        }
        if (name === "--package" || name === "--env-file" || name === "--env-file-if-exists") {
          wrapperNarrowed = true;
          if (eq === -1 && !flagExp && idx < tokens.length) {
            const valTok = tokens[idx++]!;
            if (valTok.wordSplit || valTok.expanded || Boolean(valTok.globbed)) return "uncertain-all";
          }
          continue;
        }
        const hasUncertainUnknownTail = (): boolean => hasForwardedExcludeOrRoot(tokens.slice(idx), roots, wrapperRoot);
        if (eq !== -1) {
          if (isPyWrapperRootFlag(exe, name)) {
            applyWrapperRoot(flag.slice(eq + 1), flagExp || Boolean(flagTok.globbed));
          } else if (!PY_WRAPPER_VALUE_FLAGS.has(name) && !PY_WRAPPER_BOOL_FLAGS.has(name)) {
            wrapperNarrowed = true;
            if (hasUncertainUnknownTail()) return "uncertain-all";
          }
        } else if (!flagExp && PY_WRAPPER_VALUE_FLAGS.has(flag) && idx < tokens.length) {
          const valTok = tokens[idx++]!;
          if (valTok.wordSplit || valTok.expanded || Boolean(valTok.globbed)) return "uncertain-all";
          if (isPyWrapperRootFlag(exe, flag)) applyWrapperRoot(valTok.text, valTok.expanded || valTok.wordSplit || Boolean(valTok.globbed));
        } else if (!PY_WRAPPER_BOOL_FLAGS.has(flag)) {
          // Unknown wrapper option: conservatively withhold wildcard credit, and withhold exact credit too
          // if any remaining token could be an obscured directory/exclusion flag or out-of-repo target (S90, S91).
          wrapperNarrowed = true;
          if (hasUncertainUnknownTail()) return "uncertain-all";
        }
      }
      return "ok";
    };
    const applyUvEnvDirFallback = (): void => {
      if (!sawWrapperRoot && !wrapperRootUncertain) {
        if (uvEnvDirUncertain) wrapperRootUncertain = true;
        else if (hasUvEnvDir) wrapperRoot = uvEnvDir;
      }
    };
    if (exe === "uvx") {
      inPackageWrapper = true;
      if (consumePyWrapperFlags(true, false) === "uncertain-all") return { kind: "uncertain", withholdAll: true };
      applyUvEnvDirFallback();
    } else {
      if (consumePyWrapperFlags(false, false) === "uncertain-all") return { kind: "uncertain", withholdAll: true };
      const sub = tokens[idx];
      if (sub && (sub.expanded || sub.wordSplit || sub.globbed)) {
        return { kind: "uncertain", withholdAll: true };
      }
      if (exe === "uv" && sub?.text === "tool" && tokens[idx + 1] && !tokens[idx + 1]!.expanded && !tokens[idx + 1]!.wordSplit && tokens[idx + 1]!.text === "run") {
        inPackageWrapper = true;
        idx += 2;
        if (consumePyWrapperFlags(true, false) === "uncertain-all") return { kind: "uncertain", withholdAll: true };
        applyUvEnvDirFallback();
      } else if (sub?.text === "run") {
        inPackageWrapper = true;
        idx++;
        if (consumePyWrapperFlags(true, exe === "uv") === "uncertain-all") return { kind: "uncertain", withholdAll: true };
        applyUvEnvDirFallback();
        if (uvModule) {
          const modTok = tokens[idx];
          const modArgs = tokens.slice(idx + 1);
          if (wrapperRootUncertain || !modTok || modTok.wordSplit || modTok.expanded || modTok.globbed) return { kind: "uncertain", withholdAll: true };
          if (exeName(modTok.text, winRepo) === "pytest") {
            return { kind: "runner", runner: "pytest", args: modArgs, wrapperRoot, wrapperNarrowed };
          }
          return { kind: "uncertain", withholdAll: hasForwardedExcludeOrRoot(modArgs, roots, wrapperRoot) };
        }
      } else {
        applyUvEnvDirFallback();
      }
    }
  }
  const runnerTok = tokens[idx];
  if (runnerTok && (runnerTok.expanded || runnerTok.wordSplit || runnerTok.globbed)) {
    return { kind: "uncertain", withholdAll: true };
  }
  const runner = !uvScript && runnerTok ? runnerNameFromToken(runnerTok.text, allowPackageVersion, winRepo) : undefined;
  if (runner) {
    if (wrapperRootUncertain) return { kind: "uncertain", withholdAll: true };
    let runnerArgs = tokens.slice(idx + 1);
    if ((exe === "npm" || exe === "npx") && !sawWrapperDashDash && runnerArgs[0] && !runnerArgs[0].expanded && !runnerArgs[0].wordSplit && runnerArgs[0].text === "--") {
      runnerArgs = runnerArgs.slice(1);
    }
    return { kind: "runner", runner, args: runnerArgs, wrapperRoot, wrapperNarrowed };
  }
  if (!uvScript && inPackageWrapper && runnerTok) {
    const wrappedName = exeNameFromPackageSpec(runnerTok.text, allowPackageVersion, winRepo);
    const wrappedInterp = canonicalInterpreter(wrappedName);
    if (wrappedInterp) {
      let interpArgs = tokens.slice(idx + 1);
      if ((exe === "npm" || exe === "npx") && !sawWrapperDashDash && interpArgs[0] && !interpArgs[0].expanded && !interpArgs[0].wordSplit && interpArgs[0].text === "--") {
        interpArgs = interpArgs.slice(1);
      }
      return parseScriptInterpreter(wrappedInterp, interpArgs, roots, wrapperRoot, wrapperRootUncertain, wrapperNarrowed, depth, envStripped.envVars);
    }
    // Recursively unwrap command-position prefixes and stacked package wrappers (`uv run env -S ...`, `pnpm exec uv run ...`)
    // passing the effective `wrapperRoot`, inherited env, and normalized version-stripped exe name (S131, S132, S134, S135, S138, S139).
    if (
      wrappedName === "env" ||
      wrappedName === "exec" ||
      wrappedName === "command" ||
      wrappedName === "builtin" ||
      wrappedName === "nohup" ||
      wrappedName === "time" ||
      wrappedName === "timeout" ||
      wrappedName === "gtimeout" ||
      wrappedName === "nice" ||
      wrappedName === "stdbuf" ||
      wrappedName === "npm" ||
      wrappedName === "npx" ||
      wrappedName === "pnpx" ||
      wrappedName === "bunx" ||
      wrappedName === "pnpm" ||
      wrappedName === "yarn" ||
      wrappedName === "uv" ||
      wrappedName === "uvx" ||
      wrappedName === "poetry" ||
      wrappedName === "pipenv" ||
      wrappedName === "pdm" ||
      ENV_SETTING_BUILTINS.has(wrappedName)
    ) {
      if (wrapperRootUncertain || depth >= 6) return { kind: "uncertain", withholdAll: true };
      let nestedTokens = tokens.slice(idx);
      if ((exe === "npm" || exe === "npx") && !sawWrapperDashDash && nestedTokens[1] && !nestedTokens[1].expanded && !nestedTokens[1].wordSplit && nestedTokens[1].text === "--") {
        nestedTokens = [nestedTokens[0]!, ...nestedTokens.slice(2)];
      }
      if (allowPackageVersion && wrappedName !== exeName(runnerTok.text, winRepo)) {
        nestedTokens = [{ ...nestedTokens[0]!, text: wrappedName }, ...nestedTokens.slice(1)];
      }
      const inner = parseRunnerInvocation(nestedTokens, roots, depth + 1, wrapperRoot, envStripped.envVars, winShell);
      if (inner.kind === "uncertain") return inner;
      if (inner.kind === "chdir" || inner.kind === "setenv") return { kind: "uncertain", withholdAll: false };
      if (inner.kind === "runner") {
        return {
          kind: "runner",
          runner: inner.runner,
          args: inner.args,
          wrapperRoot: inner.wrapperRoot,
          wrapperNarrowed: wrapperNarrowed || inner.wrapperNarrowed,
        };
      }
      if (inner.kind === "script") {
        if (wrapperNarrowed) return { kind: "uncertain", withholdAll: false };
        return inner;
      }
      if (inner.kind === "scoped-root") {
        if (wrapperNarrowed) return { kind: "uncertain", withholdAll: false };
        return inner;
      }
      if (wrapperNarrowed) return { kind: "uncertain", withholdAll: false };
      return wrapperRoot ? { kind: "scoped-root", rootPrefix: wrapperRoot } : { kind: "none" };
    }
  }
  const remainingArgs = tokens.slice(idx + 1);
  if (wrapperRootUncertain) return { kind: "uncertain", withholdAll: true };
  // Apply executable-path containment and script scoping to both direct and wrapped script paths,
  // including bare Python scripts executed directly by `uv run test_a.py` or `uv run --script ...` (S61, S80, S89).
  const execPath = inPackageWrapper ? runnerTok?.text : rawExe;
  const isDirectUvScript = exe === "uv" && inPackageWrapper && Boolean(execPath && (uvScript || /\.pyw?$/i.test(execPath)));
  const direct = execPath && !execPath.startsWith("@") && (isDirectUvScript || execPath.includes("/") || execPath.includes("\\"));
  const p = direct ? normalizePathInRepo(execPath, roots, wrapperRoot) : undefined;
  if (hasForwardedExcludeOrRoot(remainingArgs, roots, wrapperRoot) || remainingArgs.some((at) => RAW_EXCLUDE_OR_ROOT_FLAG.test(at.text))) {
    return { kind: "uncertain", withholdAll: true, scriptFile: p };
  }
  if (direct) {
    if (p === undefined) return { kind: "uncertain", withholdAll: true };
    if (wrapperNarrowed) return { kind: "uncertain", withholdAll: false };
    if (EXPLICIT_FILE_RE.test(p) && !GLOB_META.test(p)) return { kind: "script", file: p };
    return { kind: "uncertain", withholdAll: false, scriptFile: p };
  }
  if (wrapperNarrowed || (inPackageWrapper && remainingArgs.length > 0)) {
    return { kind: "uncertain", withholdAll: false };
  }
  if (wrapperRoot) return { kind: "scoped-root", rootPrefix: wrapperRoot };
  return { kind: "none" };
}

/**
 * Narrowing scope for wildcard `covers` globs when a command explicitly targets specific
 * test/script file(s) (e.g. `node --test test/tax.test.js`, `/usr/bin/node --test test/tax.test.js`,
 * `./node_modules/.bin/vitest run test/tax.test.ts`, `npm exec -- vitest@5.1.2 run test/tax.test.ts`,
 * `python -m pytest test/test_tax.py`, `./test/run.sh`), forwards selectors (`npm test -- test/a.test.ts`),
 * runs compound commands (`npm run build && ...`), or passes file-selection/exclusion/ambiguous/root flags.
 * Uses the unified shell-word tokenizer and shared wrapper parser across every segment of compound commands.
 * Never grants command-only credit on its own.
 */
function explicitCommandScope(
  command: string,
  roots: readonly string[],
  depth = 0,
  shellWinMode?: boolean,
  initialRoot?: string,
  inheritedEnv?: ReadonlyMap<string, EnvVarEntry>,
): CommandScope | undefined {
  if (depth > 6) {
    return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
  }
  const winMode = shellWinMode ?? isWindowsRepo(roots);
  const parsed = tokenizeCommand(command, winMode);
  if (parsed.malformed) {
    return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
  }
  if (parsed.hasOperators) {
    if (hasUnquotedShellExpansion(command, winMode)) {
      return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
    }
    // Track linear directory (`cd`/`pushd`) and exported env changes across compound segments;
    // detect non-linear shell operators during tokenization (so quoted `(...)`/`|` remain literal) and treat
    // background, subshell, pipeline, conditional, or non-`&&` directory chains conservatively (S143, S146, S148, S150).
    const hasConditionalFlow = parsed.segments.some((seg) => {
      const first = seg[0];
      if (!first || first.expanded || first.wordSplit) return false;
      const kw = winMode ? first.text.toLowerCase() : first.text;
      return CONTROL_FLOW_KEYWORDS.has(kw);
    });
    const hasUncertainFlow = parsed.hasNonLinearOp || hasConditionalFlow;
    let currentRoot = initialRoot;
    const currentEnv = new Map<string, EnvVarEntry>(inheritedEnv);
    let inAndChain = false;
    let chainHadChdir = false;
    let chainHadCondEnv = false;
    let stateUncertain = false;
    const allExcluded: ExclusionPattern[] = [];
    const literalTargets = new Set<string>();
    const literalRoots = new Set<string>();
    const otherRoots = new Set<string>();
    let unrestrictedRunner = false;
    for (let si = 0; si < parsed.segments.length; si++) {
      if (stateUncertain) {
        return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
      }
      const seg = parsed.segments[si]!;
      const segOp = parsed.segmentOps[si];
      const segInv = parseRunnerInvocation(seg, roots, depth, currentRoot, currentEnv, winMode);
      if (segInv.kind === "chdir") {
        if (hasUncertainFlow) return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
        currentRoot = segInv.dir;
        chainHadChdir = true;
      } else if (segInv.kind === "setenv") {
        const winRepo = isWindowsRepo(roots);
        const touchesWatched =
          [...segInv.envUpdates.keys()].some((k) => watchedEnvAlias(k, winRepo, winMode) !== undefined) ||
          Boolean(segInv.unsetKeys?.some((k) => watchedEnvAlias(k, winRepo, winMode) !== undefined));
        if (touchesWatched) {
          if (hasUncertainFlow) return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
          for (const [k, v] of segInv.envUpdates) currentEnv.set(k, v);
          if (segInv.unsetKeys) {
            for (const k of segInv.unsetKeys) currentEnv.delete(k);
          }
          if (inAndChain) chainHadCondEnv = true;
        }
      } else if (segInv.kind === "uncertain") {
        if (segInv.withholdAll || (!segInv.skipRawFlagScan && seg.some((tok) => RAW_EXCLUDE_OR_ROOT_FLAG.test(tok.text)))) {
          return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
        }
      } else if (segInv.kind === "runner") {
        const segScope = collectExplicitRunnerScope(segInv.runner, segInv.args, roots, segInv.wrapperRoot, segInv.wrapperNarrowed, winMode);
        const targets = segScope?.literalTargets ?? segScope?.scoped;
        // A name filter can narrow tests without limiting discovery to a particular file.
        if (!targets?.size && !segScope?.rootPrefix) unrestrictedRunner = true;
        for (const target of targets ?? []) literalTargets.add(target);
        if (!targets?.size && segScope?.rootPrefix) literalRoots.add(segScope.rootPrefix);
        if (segScope?.excluded.length) {
          // Preserve each segment's root/dir resolution bases on its exclusions when aggregating (S144).
          const segBases = segScope.excludeBases?.length ? segScope.excludeBases : segScope.rootPrefix ? [segScope.rootPrefix] : undefined;
          for (const ex of segScope.excluded) {
            allExcluded.push(!ex.fromCwd && segBases && !ex.bases ? { ...ex, bases: segBases } : ex);
          }
        }
      } else if (segInv.kind === "script") {
        literalTargets.add(segInv.file);
      } else if (segInv.kind === "scoped-root") {
        // A setup step in the same directory cannot expand a runner's explicit targets.
        otherRoots.add(segInv.rootPrefix);
      } else if (segInv.kind === "none" && seg.some((tok) => RAW_EXCLUDE_OR_ROOT_FLAG.test(tok.text))) {
        return { scoped: new Set(), excluded: [{ raw: "", regex: false }] };
      }
      if (segOp === "&&") {
        inAndChain = true;
      } else {
        if (chainHadChdir || chainHadCondEnv) stateUncertain = true;
        inAndChain = false;
        chainHadChdir = false;
        chainHadCondEnv = false;
      }
    }
    // Compound or redirected commands whose segments cannot all be statically scoped withhold wildcard covers credit (S45, S52, S141).
    if (unrestrictedRunner) return { scoped: new Set(), excluded: allExcluded };
    return { scoped: new Set(), literalTargets, literalRoots: literalTargets.size || literalRoots.size ? literalRoots : otherRoots, excluded: allExcluded };
  }
  const inv = parseRunnerInvocation(parsed.tokens, roots, depth, initialRoot, inheritedEnv, winMode);
  if (inv.kind === "chdir" || inv.kind === "setenv") {
    return { scoped: new Set(), excluded: [] };
  }
  if (inv.kind === "uncertain") {
    return {
      scoped: new Set(),
      excluded: inv.withholdAll || (!inv.skipRawFlagScan && RAW_EXCLUDE_OR_ROOT_FLAG.test(command)) ? [{ raw: "", regex: false }] : [],
    };
  }
  if (inv.kind === "scoped-root") {
    return { rootPrefix: inv.rootPrefix, excludeBases: [inv.rootPrefix], excluded: [] };
  }
  if (inv.kind === "script") {
    return { scoped: new Set([inv.file]), excluded: [] };
  }
  if (inv.kind === "runner") {
    return collectExplicitRunnerScope(inv.runner, inv.args, roots, inv.wrapperRoot, inv.wrapperNarrowed, winMode);
  }
  return undefined;
}

/** A change to a script or test invoked by the command can explain why it fails on just one side. */
export function explicitCheckFiles(repo: string, command: string): ReadonlySet<string> {
  const roots = repoRootsPosix(repo);
  const winMode = isWindowsRepo(roots);
  const parsed = tokenizeCommand(command, winMode);
  const files = new Set<string>();
  let cwd: string | undefined;
  for (const segment of parsed.segments) {
    const inv = parseRunnerInvocation(segment, roots, 0, cwd);
    if (inv.kind === "chdir") cwd = inv.dir;
    else if (inv.kind === "script") files.add(inv.file);
    else if (inv.kind === "uncertain" && inv.scriptFile) files.add(inv.scriptFile);
    else if (inv.kind === "runner") {
      const scope = collectExplicitRunnerScope(inv.runner, inv.args, roots, inv.wrapperRoot, inv.wrapperNarrowed, winMode, "comparison");
      for (const path of scope?.literalTargets ?? scope?.scoped ?? []) files.add(path);
    }
  }
  return files;
}

/**
 * A proof-time mapping or a direct script target suggests scope. Neither establishes that a test ran.
 * A literal mapping, like a glob, cannot expand a known set of runner targets or override its root.
 */
function proofTargetsFile(proof: CanFailEntry, file: string, repoRoots: readonly string[]): boolean {
  if (proof.covers?.length) {
    try {
      const scope = explicitCommandScope(proof.command, repoRoots);
      if (scope && isExcludedByCommand(file, scope.excluded, repoRoots, scope.excludeBases ?? (scope.rootPrefix ? [scope.rootPrefix] : undefined))) {
        // Explicitly excluded by the command (exact path, directory, glob, regex, or uncertain root/exclusion): never credit through covers.
      } else if (scope?.scoped?.size) {
        if (scope.scoped.has(file) && matchesAny(file, proof.covers)) return true;
      } else if (scope?.rootPrefix && file !== scope.rootPrefix && !file.startsWith(`${scope.rootPrefix}/`)) {
        // A root override restricts broad discovery to that directory.
      } else if (scope?.scoped) {
        const inScope = (!scope.literalTargets?.size && !scope.literalRoots?.size)
          || scope.literalTargets?.has(file)
          || [...(scope.literalRoots ?? [])].some((root) => file === root || file.startsWith(`${root}/`));
        if (inScope && proof.covers.some((g) => !GLOB_META.test(g) && normRel(g) === file)) return true;
      } else if (matchesAny(file, proof.covers)) {
        return true;
      }
    } catch {
      // Malformed glob matches nothing.
    }
  }
  const winRepo = isWindowsRepo(repoRoots);
  const rawTokens = simpleTokens(proof.command, winRepo);
  if (!rawTokens) return false;
  const tokens = rawTokens.map((t) => t.text);
  const normCmdPath = (raw: string): string => normRel(winRepo ? raw.replace(/\\/g, "/") : raw);
  // Direct executable with an explicit path (not a bare PATH lookup like `verify.sh`), e.g. `./verify.sh` or `.\verify.cmd` (S105, S168, S171).
  if (!rawTokens[0]!.globbed && (tokens[0]!.includes("/") || (winRepo && tokens[0]!.includes("\\"))) && normCmdPath(tokens[0]!) === file) {
    return true;
  }
  const exe = basename(winRepo ? tokens[0]!.replace(/\\/g, "/") : tokens[0]!);
  // Direct script interpreter + script path with no flags in between, e.g. `node test/leap.test.js` or `python test\test_a.py` (S105, S168, S171).
  // Reject unquoted globs in the executable or script operand while allowing trailing script arguments such as `fixtures/*.json`.
  if (
    !rawTokens[0]!.globbed &&
    canonicalInterpreter(exeName(tokens[0]!, winRepo)) &&
    rawTokens[1] &&
    !rawTokens[1].globbed &&
    !tokens[1]!.startsWith("-") &&
    normCmdPath(tokens[1]!) === file
  ) {
    return true;
  }
  // `va [global flags] formal [known flags] <path>...` or `node <copy>/dist/cli.js [global flags] formal ...`
  // discovers lowercase `.cfg` files only, skipping .git and TOOL_DIRS; keep strict glob rejection across all operands.
  const isVaExe = exe === "va" || exe === "va.cmd";
  const isNodeVa = (exe === "node" || exe === "node.exe") && Boolean(tokens[1] && /(?:^|[\\/])dist[\\/]cli\.js$/.test(tokens[1]));
  if ((isVaExe || isNodeVa) && file.endsWith(".cfg") && !rawTokens.some((t) => t.globbed)) {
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
        const p = normCmdPath(raw);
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

/** A normal proof's expect applies to the break. For a reproduction it classifies the unbroken run. */
function attemptKey(e: CheckEntry | CanFailEntry): string {
  return JSON.stringify([checkKey(e), e.timeoutSeconds, e.bounds, e.reproduces, e.reproduces ? e.expect : undefined]);
}

/** Keep each set of settings on the selected checkout visible, even after a retry with another timeout. */
function attemptsBySettings(row: { shown: CheckEntry; all: CheckEntry[] }, subject: ReportSubject) {
  const { shown, all } = row;
  const covers = shown.checkId !== undefined ? subject.checks?.[shown.checkId]?.covers : undefined;
  const files = filesKey(shown, covers, subject.outputs);
  const current = onThisCode(shown, subject);
  const groups = new Map<string, CheckEntry[]>();
  for (const e of all) {
    if (filesKey(e, covers, subject.outputs) !== files) continue;
    // An absent note can have the same recorded key even when only one attempt counted its later addition.
    if (current && e !== shown && !onThisCode(e, subject)) continue;
    const key = attemptKey(e);
    const group = groups.get(key);
    if (group) group.push(e);
    else groups.set(key, [e]);
  }
  return [...groups.values()].map((attempts) => ({ last: attempts.at(-1)!, attempts, split: groups.size > 1 }));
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
  // One row per check and settings, and one line per check and break: the latest on this code (with matching
  // targeted untracked outputs), or else the latest. Count all comparable attempts when reporting flakes.
  const repoRoots = repoRootsPosix(run.repo);
  const targetedMatchCache = new Map<CanFailEntry, boolean>();
  const targetedOutputsMatch = (p: CanFailEntry): boolean => {
    const cached = targetedMatchCache.get(p);
    if (cached !== undefined) return cached;
    const ok = !(subject.outputs ?? []).some((outPath) => proofTargetsFile(p, outPath, repoRoots) && !proofMatchesFileState(p, outPath, subject));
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
    // Retrying the same comparison with a different description cannot hide a disagreement.
    const key = c.comparison
      ? JSON.stringify(["comparison", attemptKey(c), c.comparison.patterns ?? [c.expect], c.comparison.baseCommit, c.comparison.customKeep,
        filesKey(c, c.checkId ? subject.checks?.[c.checkId]?.covers : undefined, subject.outputs)])
      : JSON.stringify([checkKey(c), c.breakDescription, c.brokenFiles]);
    const group = proofGroups.get(key);
    if (group) group.push(c);
    else proofGroups.set(key, [c]);
  }
  const conflictingComparisons = new Set<CanFailEntry>();
  const proofs = [...proofGroups.values()].map((all) => {
    const shown = [...all].reverse().find(proofCurrent) ?? all.at(-1)!;
    if (shown.comparison && all.some((p) => p.comparison?.status !== shown.comparison?.status && proofCurrent(p) === proofCurrent(shown))) {
      conflictingComparisons.add(shown);
    }
    return shown;
  });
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

  const disputed = new Set<string>();
  const conflictingRows = new Set<CheckEntry>();
  for (const p of canFail) {
    // A different break can fail for an unrelated reason. Only a conflicting result on the
    // unbroken side counts against a previous proof for the same settings.
    const unstableClean = p.verdict === "flaky" && (p.rerun || !p.times || p.cleanPasses !== (p.reproduces ? 0 : p.times));
    // No-tests can take precedence over a failing unbroken run. Check that side separately.
    const emptyConflict = p.verdict === "no-tests" && (p.unconfirmedRepro || p.noTestsOn === "current" || p.noTestsOn === "restored"
      || (p.cleanPasses ?? Number(p.clean.passed)) !== (p.reproduces ? 0 : p.times ?? 1));
    const contradicts = p.comparison || unstableClean || emptyConflict || p.verdict === "inverted" || p.verdict === "baseline-fails"
      || p.verdict === "does-not-reproduce" || (p.reproduces && p.verdict === "wrong-reason");
    if (!contradicts) continue;
    const key = attemptKey(p);
    if (!disputed.has(key) && proofCurrent(p)) disputed.add(key);
  }
  if (rows.length) {
    out.push("| Check | Result | Time |", "| --- | --- | --- |");
    for (const { last: c, attempts, split } of rows.flatMap((row) => attemptsBySettings(row, subject))) {
      const command = mdCode(c.command, { table: true });
      const label = c.checkId ? `${mdText(c.checkId)}: ${command}` : c.name !== c.command ? `${mdText(c.name)}: ${command}` : command;
      const failed = c.result.timedOut ? "**timed out**" : c.result.spawnError ? "**could not start**" : `**FAIL** (exit ${c.result.exitCode ?? c.result.signal})`;
      const runs = attempts.length;
      const anyFlaky = attempts.some((a) => Boolean(a.flaky));
      let totalAttempts = 0;
      let totalPasses = 0;
      let totalReproduced = 0;
      for (const a of attempts) {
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
      // Separate invocations can disagree just as attempts within one --repeat can.
      const conflict = runs > 1 && (anyFlaky || mixed);
      const knownFiles = c.code !== undefined || (c.head && (!c.dirty || c.changes));
      const verdict = knownFiles || anyFlaky ? "**flaky**" : "**results differ, files unknown**";
      const latestFailure = conflict && !c.result.passed && !showsBug(c)
        ? `${failed}${c.notReproduced ? `, not the bug: ${mdText(c.notReproduced)}` : ""}, `
        : "";
      if (conflict) conflictingRows.add(c);
      const unverified = attempts.some((a) => a.noTests) ? "**runner reported no tests**" :
        attempts.some((a) => a.unconfirmedTests) ? "**test execution unconfirmed**" :
        attempts.some((a) => a.incompleteOutput) ? "**output truncated**" : "";
      if ((conflict || unverified || !metExpectation(c)) && onThisCode(c, subject)) disputed.add(attemptKey(c));
      const status = conflict
        ? c.reproduces
          ? `${verdict} (reproduced ${totalReproduced} of ${totalAttempts}, passed ${totalPasses} of ${totalAttempts} across ${runs} runs)`
          : `${verdict} (passed ${totalPasses} of ${totalAttempts} across ${runs} runs)`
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
      const tries = !conflict && runs > 1 ? ` (${runs} runs, latest shown)` : "";
      const bounds = c.bounds ? ` (bounds: ${mdText(c.bounds)})` : "";
      const timeout = split && c.timeoutSeconds !== undefined ? ` (timeout: ${c.timeoutSeconds}s)` : "";
      const expected = split && c.expect !== undefined ? ` (expect: ${mdCode(c.expect, { table: true })})` : "";
      const finding = split && c.reproduces ? ` (finding: ${mdText(c.reproduces)})` : "";
      const summary = unverified && !conflict && c.result.passed ? unverified : (unverified ? unverified + ", " : "") + latestFailure + status;
      out.push(`| ${label} | ${summary}${bounds}${timeout}${expected}${finding}${tries} | ${seconds(c.result.durationMs)} |`);
    }
    out.push("");
  }

  // A repro check that failed in this run, or was proven with a fix, is a bug shown, not a failure.
  const reproduced = new Map<string, string>();
  for (const c of proofs) {
    if (c.verdict !== "reproduces") continue;
    const place = proofStanding(c);
    if (isCurrent(place) && disputed.has(attemptKey(c))) continue;
    const proof = isCurrent(place) ? "Fails on this code and passes when" : place === "redefined" ? "Failed for the check before it changed, and passed when" : "Failed on other code and passed when";
    reproduced.set(c.checkId ?? c.name, `${mdText(bare(c.reproduces ?? ""))}. ${proof} ${mdText(clause(c.breakDescription))}.`);
  }
  for (const { shown: c } of rows) {
    const who = c.checkId ?? c.name;
    if (showsBug(c) && !conflictingRows.has(c) && !disputed.has(attemptKey(c)) && !reproduced.has(who)) reproduced.set(who, `${mdText(bare(c.reproduces ?? ""))}. ${onThisCode(c, subject) ? "Fails on this code" : "Failed on other code"}.`);
  }
  if (reproduced.size) {
    out.push("### Reproduced bugs", "");
    for (const [who, text] of reproduced) out.push(`- ${mdCode(who)}: ${text}`);
    out.push("");
  }

  const seen = proofs.filter((c) => c.verdict !== "reproduces" || (proofCurrent(c) && disputed.has(attemptKey(c))));
  if (seen.length) {
    out.push("### Seen failing first", "");
    const retryAdvice = `Save the conflicting results with ${mdCode(`va report --run ${run.runId} --close`)}. Fix the cause, then repeat the check and proof in a fresh run.`;
    for (const c of seen) {
      const who = mdCode(c.checkId ?? c.name);
      const what = mdText(clause(c.breakDescription));
      // The code the proof's unbroken side ran on: this code, or another commit or other uncommitted changes.
      const place = proofStanding(c);
      const here = isCurrent(place) ? "this code" : "the code it ran on";
      if (c.comparison) {
        const observation = conflictingComparisons.has(c)
          ? `The comparisons disagree on ${here}. The result against ${c.comparison.baseCommit.slice(0, 10)} is inconclusive. ${retryAdvice}`
          : mdText(comparisonText(c.comparison, here));
        const verdict = c.comparison.status === "inconclusive" ? ` ${mdCode(c.verdict)}` : "";
        const additional = c.comparison.patterns?.[1];
        const filter = typeof additional === "string" ? ` with ${mdCode("--expect " + additional)}` : "";
        out.push(`- **${who}**${filter}${verdict} ${observation}`);
        continue;
      }
      const files = c.brokenFiles.length ? ` (${c.brokenFiles.slice(0, 4).map((f) => mdCode(f)).join(", ")}${c.brokenFiles.length > 4 ? ", ..." : ""})` : "";
      switch (c.verdict) {
        case "reproduces":
          out.push(`- ${who} has **conflicting results on this code** for ${mdText(bare(c.reproduces ?? ""))}. ${retryAdvice}`);
          break;
        case "can-fail":
          if (c.crash) out.push(`- ${who} fails when ${what}${files}, **but only because the code stopped loading**: ${mdCode(c.crash)}.`);
          else if (isCurrent(place) && disputed.has(attemptKey(c))) out.push(`- ${who} caught the break when ${what}${files}, but has **conflicting results on this code**. ${retryAdvice}`);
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
          out.push(`- **${who} ran no tests**${c.noTestsOn === "restored" ? " after the restore" : ""} (${mdCode(c.crash ?? "")}), so its fail-first run when ${what}${files} shows nothing.`);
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
        if (latest && isPassingProof(latest) && !disputed.has(attemptKey(latest))) out.push(latest);
      }
      return out;
    };
    const staleProofs = proofs.filter((c) => isPassingProof(c) && !proofCurrent(c));
    type Bucket = "critical" | "unproven" | "indirect" | "mapped" | "proven";
    const priorityOf: Record<Bucket, number> = { critical: 0, unproven: 1, indirect: 2, mapped: 3, proven: 4 };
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
      const direct = validForFile.filter((p) => proofTargetsFile(p, f.path, repoRoots));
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
            line: `- ${label}: **committed version differs from local working tree** (only the local copy was in scope for ${names}). Commit or revert local changes and re-prove.`,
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
        items.push({ bucket: "mapped", path: f.path, line: `- ${label}: **execution unconfirmed** (in scope for ${names}).` });
      } else if (validForFile.length) {
        const names = listOf([...new Set(validForFile.map((p) => mdCode(p.checkId ?? p.name)))]);
        items.push({
          bucket: "indirect",
          path: f.path,
          line: `- ${label}: **no proof directly covers this path** (current proofs on this code: ${names} — confirm one runs this file).`,
        });
      } else if (staleForFile.length) {
        const staleDirect = staleForFile.filter((p) => proofTargetsFile(p, f.path, repoRoots));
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
    if (items.some((item) => item.bucket === "mapped")) {
      out.push("A fail-first proof shows that a command caught a break. Check the runner output to see which tests ran.", "");
    }
    if (subject.diffChecks.note) out.push(mdText(subject.diffChecks.note), "");
    if (shown.length) {
      out.push(subject.diffChecks.base ? `Changed since ${mdCode(subject.diffChecks.base)}:` : "Changed in uncommitted files:", "");
      for (const item of shown) out.push(item.line);
      if (hidden.length) {
        const counts: Record<Bucket, number> = { critical: 0, unproven: 0, indirect: 0, mapped: 0, proven: 0 };
        for (const h of hidden) counts[h.bucket]++;
        const breakdown = [
          counts.critical ? `${counts.critical} deletion/removal/invalid warning${counts.critical === 1 ? "" : "s"}` : "",
          counts.unproven ? `${counts.unproven} not re-proven` : "",
          counts.indirect ? `${counts.indirect} without direct proof` : "",
          counts.mapped ? `${counts.mapped} with execution unconfirmed` : "",
          counts.proven ? `${counts.proven} re-proven` : "",
        ].filter(Boolean);
        out.push(`- ...and ${hidden.length} more changed test or check file${hidden.length === 1 ? "" : "s"} (${breakdown.join(", ")}).`);
      }
      out.push("");
    }
  }

  out.push("### Not verified", "");
  const nv = new Set(notes.filter((n) => n.kind === "not-verified").map((n) => n.text));
  for (const check of checks) if (typeof check.strictFailure === "string") nv.add(check.strictFailure);
  if (nv.size) for (const text of nv) out.push(`- ${mdText(text)}`);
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
      const { reproduces: _r, expect: _e, notReproduced: _n, reproduced: _rc, flaky: _f, ...plain } = e;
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
