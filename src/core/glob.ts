// Glob matcher for repo-relative POSIX paths, used for check covers and can-fail keep globs.
//
// Syntax: `*` and `?` match inside one path segment. `**` as a whole segment matches zero or more
// segments; inside a segment it acts like `*`. `{a,b}` lists alternatives and may nest. `[abc]`,
// `[a-z]`, and `[!abc]` match one character. Anything else is literal, including an unclosed `{` or `[`.
// `*` also matches names that start with a dot, and matching is case-sensitive.
// These are minimatch's rules with `dot: true`; test/properties/glob.test.ts checks that the two agree.
// One difference: `\` is a path separator, as in Windows paths, never an escape. A pattern typed on
// Windows, such as `src\**`, means `src/**`.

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

/** Expands `{a,b}` alternatives. Braces with no top-level comma, or with no closing brace, stay literal. */
export function expandBraces(glob: string): string[] {
  for (let open = glob.indexOf("{"); open !== -1; open = glob.indexOf("{", open + 1)) {
    const close = closingBrace(glob, open);
    if (close === -1) continue;
    const pre = glob.slice(0, open);
    const body = glob.slice(open + 1, close);
    const post = expandBraces(glob.slice(close + 1));
    const parts = braceParts(body);
    const middles = parts.length > 1 ? parts.flatMap(expandBraces) : expandBraces(body).map((b) => `{${b}}`);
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

function segmentSource(seg: string): string {
  if (/^\*+$/.test(seg)) return "[^/]+";
  let re = "";
  for (let i = 0; i < seg.length; ) {
    const c = seg[i]!;
    if (c === "*") {
      re += "[^/]*";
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
  return re;
}

/** Regex source for one brace-free pattern. A run of slashes after the start counts as one. */
function patternSource(glob: string): string {
  const segs = glob.replace(/(?<=[^/])\/{2,}/g, "/").split("/");
  let re = "";
  for (let k = 0; k < segs.length; k++) {
    const last = k === segs.length - 1;
    if (segs[k] === "**") {
      if (!last && segs[k + 1] === "**") continue;
      re += last ? ".*" : "(?:.*/)?";
    } else {
      re += segmentSource(segs[k]!) + (last ? "" : "/");
    }
  }
  return re;
}

export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^(?:${expandBraces(glob).map(patternSource).join("|")})$`);
}

interface Matcher {
  re: RegExp;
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
  return { re: globToRegExp(p), baseName: !p.includes("/") };
}

/** A path or pattern with every `\` turned into `/`. Covers are stored this way. */
export function forwardSlashes(pathOrPattern: string): string {
  return pathOrPattern.replace(/\\/g, "/");
}

function test(m: Matcher, path: string): boolean {
  const normalized = forwardSlashes(path).replace(/^(?:\.\/)+/, "");
  return m.re.test(m.baseName ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized);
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
