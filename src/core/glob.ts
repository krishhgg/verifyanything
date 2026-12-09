// Glob matcher for repo-relative POSIX paths, used for check covers and can-fail keep globs.
//
// Syntax: `*` and `?` match inside one path segment. `**` as a whole segment matches zero or more
// segments; inside a segment it acts like `*`. `{a,b}` lists alternatives and may nest. `[abc]`,
// `[a-z]`, and `[!abc]` match one character. Anything else is literal, including an unclosed `{` or `[`.
// `*` also matches names that start with a dot, and matching is case-sensitive.
// These are minimatch's rules with `dot: true`; test/properties/glob.test.ts checks that the two agree.
// One difference: `\` is a path separator, as in Windows paths, never an escape. A pattern typed on
// Windows, such as `src\**`, means `src/**`.
//
// A glob may come from a committed checks.json, so matching must stay fast whatever it holds. The regex
// never backtracks into a `*` or a `**/` it has placed (see patternSource), so the time grows with the
// path times the pattern. A glob longer than MAX_GLOB_LENGTH, or whose braces expand past
// MAX_BRACE_PATTERNS, is refused, since its size alone would make matching slow.

/** The longest glob va matches. */
export const MAX_GLOB_LENGTH = 4096;
/** The most patterns a glob's braces may expand to. */
export const MAX_BRACE_PATTERNS = 256;
/** The most characters, over all the patterns, a glob's braces may expand to. */
const MAX_EXPANDED_LENGTH = 65_536;

/** Index of the `}` that closes the `{` at `open`, or -1. */
function closingBrace(glob: string, open: number): number {
  let depth = 0;
  for (let j = open; j < glob.length; j++) {
    if (glob[j] === "{") depth += 1;
    else if (glob[j] === "}" && --depth === 0) return j;
  }
  return -1;
}

/** Splits a brace body on its top-level commas. */
function braceParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let j = 0; j < body.length; j++) {
    if (body[j] === "{") depth += 1;
    else if (body[j] === "}") depth -= 1;
    else if (body[j] === "," && depth === 0) {
      parts.push(body.slice(start, j));
      start = j + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * Splits a comma list of globs, as `va checks add --covers 'src/**,test/**'` takes. A comma inside
 * `{...}` or a `[...]` class belongs to its glob, so `*.{ts,tsx}` stays one glob.
 */
/**
 * The most glob pieces the covers of one registry may expand to together. Each cover's own limits still
 * let a few covers cost minutes: drift tests every piece of every cover against every file. This repo's
 * registry of about 300 checks uses about 360.
 */
export const MAX_REGISTRY_PIECES = 8192;

/** What matching a glob costs: for each pattern its braces expand to, one plus its runs of `*`. */
export function globPieces(glob: string): number {
  return expandBraces(forwardSlashes(glob)).reduce((n, p) => n + 1 + (p.match(/\*+/g)?.length ?? 0), 0);
}

export function splitGlobList(list: string): string[] {
  const globs: string[] = [];
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === "{") {
      const close = closingBrace(list, i);
      if (close !== -1) i = close;
    } else if (c === "[") {
      // The class's first character is part of it, even `]`. A class never crosses a `/`.
      let j = i + (list[i + 1] === "!" || list[i + 1] === "^" ? 3 : 2);
      while (j < list.length && list[j] !== "]" && list[j] !== "/") j += 1;
      if (list[j] === "]") i = j;
    } else if (c === ",") {
      globs.push(list.slice(start, i));
      start = i + 1;
    }
  }
  globs.push(list.slice(start));
  return globs.map((g) => g.trim()).filter(Boolean);
}

/** Whether every `{` in the glob has a closing `}`. An unclosed one is plain text. */
export function bracesClosed(glob: string): boolean {
  for (let open = glob.indexOf("{"); open !== -1; open = glob.indexOf("{", open + 1)) if (closingBrace(glob, open) === -1) return false;
  return true;
}

/** Why a glob is too big to match, as the end of a sentence about it, or undefined when it is fine. */
export function globProblem(glob: string): string | undefined {
  if (glob.length > MAX_GLOB_LENGTH) return `is ${glob.length} characters long. A glob can be at most ${MAX_GLOB_LENGTH}.`;
  try {
    expandBraces(glob);
  } catch (e) {
    if (e instanceof TooManyPatterns) return `${e.reason}. Split it into smaller covers, or list fewer alternatives in its braces.`;
    throw e;
  }
  return undefined;
}

/** A glob, cut short for a message. */
export function shortGlob(glob: string): string {
  return glob.length > 60 ? `${glob.slice(0, 60)}...` : glob;
}

class TooManyPatterns extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * Expands `{a,b}` alternatives. Braces with no top-level comma, or with no closing brace, stay literal.
 * Throws when the glob is longer than MAX_GLOB_LENGTH or expands past MAX_BRACE_PATTERNS, checked before
 * each step builds its patterns, so `{a,b}{a,b}...` stops early instead of building millions.
 */
export function expandBraces(glob: string): string[] {
  if (glob.length > MAX_GLOB_LENGTH) throw new Error(`The glob "${shortGlob(glob)}" ${globProblem(glob)}`);
  try {
    return expand(glob);
  } catch (e) {
    if (e instanceof TooManyPatterns) {
      e.message = `The glob "${shortGlob(glob)}" ${e.reason}.`;
      throw e;
    }
    throw e;
  }
}

function expand(glob: string): string[] {
  for (let open = glob.indexOf("{"); open !== -1; open = glob.indexOf("{", open + 1)) {
    const close = closingBrace(glob, open);
    if (close === -1) continue;
    const pre = glob.slice(0, open);
    const body = glob.slice(open + 1, close);
    const post = expand(glob.slice(close + 1));
    const parts = braceParts(body);
    const middles = parts.length > 1 ? parts.flatMap(expand) : expand(body).map((b) => `{${b}}`);
    if (middles.length * post.length > MAX_BRACE_PATTERNS) throw new TooManyPatterns(`expands to more than ${MAX_BRACE_PATTERNS} patterns`);
    const length = (list: string[]): number => list.reduce((n, x) => n + x.length, 0);
    if (middles.length * post.length * pre.length + length(middles) * post.length + length(post) * middles.length > MAX_EXPANDED_LENGTH) throw new TooManyPatterns(`expands to more than ${MAX_EXPANDED_LENGTH} characters`);
    return [...new Set(middles.flatMap((m) => post.map((p) => pre + m + p)))];
  }
  return [glob];
}

const escapeRe = (c: string): string => c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** A `[...]` class starting at `open`, as regex source, or undefined if it is not closed. */
function charClass(seg: string, open: number): { source: string; end: number } | undefined {
  let i = open + 1;
  const negate = seg[i] === "!" || seg[i] === "^";
  if (negate) i += 1;
  const first = i;
  let body = "";
  let valid = true;
  while (i < seg.length && (seg[i] !== "]" || i === first)) {
    const lo = seg[i]!;
    if (seg[i + 1] === "-" && i + 2 < seg.length && seg[i + 2] !== "]") {
      const hi = seg[i + 2]!;
      if (lo > hi) valid = false;
      body += `${escapeRe(lo)}-${escapeRe(hi)}`;
      i += 3;
    } else {
      body += escapeRe(lo);
      i += 1;
    }
  }
  if (i >= seg.length) return undefined;
  // A reversed range like [z-a] matches nothing, as in minimatch.
  const source = valid ? `(?!/)[${negate ? "^" : ""}${body}]` : "(?!)";
  return { source, end: i + 1 };
}

/**
 * Regex source that matches `source` once, at the first place it can, and never backtracks into it: a
 * lookahead captures the match, and a backreference consumes it. Each call gets a new group name.
 */
type Atomic = (source: string) => string;

function atomics(): Atomic {
  let n = 0;
  return (source) => {
    n += 1;
    return `(?=(?<a${n}>${source}))\\k<a${n}>`;
  };
}

/**
 * Regex source for one path segment. Between its stars are fixed-length pieces, and each piece is placed
 * at its first match after the one before. That leaves the most room for the rest, so no star needs to
 * try another length, and a pattern like `*a*a*a*b` takes time in proportion to the name, not a power of it.
 */
function segmentSource(seg: string, atomic: Atomic): string {
  if (/^\*+$/.test(seg)) return atomic("[^/]+");
  const pieces: string[] = [];
  let re = "";
  for (let i = 0; i < seg.length; ) {
    const c = seg[i]!;
    if (c === "*") {
      pieces.push(re);
      re = "";
      while (seg[i] === "*") i += 1;
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else {
      const cls = c === "[" ? charClass(seg, i) : undefined;
      if (cls) {
        re += cls.source;
        i = cls.end;
      } else {
        re += escapeRe(c);
        i += 1;
      }
    }
  }
  pieces.push(re);
  if (pieces.length === 1) return re;
  const first = pieces.shift()!;
  const last = pieces.pop()!;
  // The last piece ends where the segment ends: at the next `/`, or at the end of the path.
  return first + pieces.map((p) => atomic(`[^/]*?${p}`)).join("") + atomic(`[^/]*${last}(?![^/])`);
}

/**
 * Regex source for one brace-free pattern. A run of slashes after the start counts as one. `**` matches
 * any characters, line breaks too. The segments between two `**` are placed at the first folder where
 * they match, which leaves the most room for the rest, as segmentSource does for the pieces between stars.
 */
function patternSource(glob: string, atomic: Atomic): string {
  const segs = glob.replace(/(?<=[^/])\/{2,}/g, "/").split("/");
  let re = "";
  for (let k = 0; k < segs.length; k++) {
    const last = k === segs.length - 1;
    if (segs[k] === "**") {
      if (!last && segs[k + 1] === "**") continue;
      if (last) {
        re += "[^]*";
        continue;
      }
      const next = segs.indexOf("**", k + 1);
      if (next === -1) {
        // After the last `**`, the rest must end the path; only this one `**` is left to try lengths.
        re += "(?:[^]*/)?";
        continue;
      }
      re += atomic(`(?:[^]*?/)??${segs.slice(k + 1, next).map((s) => `${segmentSource(s, atomic)}/`).join("")}`);
      k = next - 1;
    } else {
      re += segmentSource(segs[k]!, atomic) + (last ? "" : "/");
    }
  }
  return re;
}

/**
 * One regex for each pattern the glob's braces expand to; a path matches the glob when it matches one.
 * They stay apart because the lookaheads add up: one regex for 256 patterns of 90 stars each is more than
 * V8 compiles, while each of the 256 is small.
 */
export function globToRegExps(glob: string): RegExp[] {
  return expandBraces(glob).map((g) => new RegExp(`^(?:${patternSource(g, atomics())})$`));
}

interface Matcher {
  res: RegExp[];
  /** The pattern has no slash, so it is tested against the file name. */
  baseName: boolean;
}

/**
 * A pattern without a slash matches the file name at any depth: `*.py` matches `a/b/c.py`.
 * A pattern ending in `/` matches everything under that directory: `docs/` is `docs/**`.
 * A leading `./` on the path or the pattern is ignored.
 */
function compile(pattern: string): Matcher {
  let p = forwardSlashes(pattern).replace(/^(?:\.\/)+/, "");
  if (p.endsWith("/")) p += "**";
  return { res: globToRegExps(p), baseName: !p.includes("/") };
}

/** A path or pattern with every `\` turned into `/`. Covers are stored this way. */
export function forwardSlashes(pathOrPattern: string): string {
  return pathOrPattern.replace(/\\/g, "/");
}

function test(m: Matcher, path: string): boolean {
  const normalized = forwardSlashes(path).replace(/^(?:\.\/)+/, "");
  const subject = m.baseName ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
  return m.res.some((re) => re.test(subject));
}

export function matchesGlob(path: string, pattern: string): boolean {
  return test(compile(pattern), path);
}

// Compiled once per list of patterns, such as one check's covers. Keyed by the list itself, so nothing
// is kept after the list is gone. Do not change a list after matching with it.
const compiled = new WeakMap<readonly string[], Matcher[]>();

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  let matchers = compiled.get(patterns);
  if (!matchers || matchers.length !== patterns.length) {
    matchers = patterns.map(compile);
    compiled.set(patterns, matchers);
  }
  return matchers.some((m) => test(m, path));
}
