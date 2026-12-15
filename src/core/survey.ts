import { realpathSync } from "node:fs";
import { basename as pathBasename, join, resolve } from "node:path";
import { MAX_WALK_FILES, exists, listRepoFiles, readJson, readText, basename, dirname, extname } from "./files.js";
import { currentBranch, dirtyFiles, GitReadError, headCommit, isGitRepo, remoteUrl } from "./git.js";
import {
  CODE_EXTS,
  PY_MANIFEST,
  FORMAL_SIGNALS,
  LANGUAGE_BY_EXT,
  MANIFEST_SIGNATURES,
  MCP_SERVER_IMPORT,
  MCP_SERVER_START,
  NONDETERMINISM_SIGNALS,
  NPM_FRAMEWORKS,
  NPM_TEST_TOOLS,
  PURE_NAME_TOKENS,
  SURFACE_PRIORITY,
  type DepSignature,
} from "./signatures.js";
import type { Evidence, Fact, Hotspot, RepoCommand, Signal, Surface, SurfaceKind, Survey } from "./types.js";

interface PackageJson {
  name?: string;
  main?: string;
  module?: string;
  exports?: unknown;
  bin?: string | Record<string, string>;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  workspaces?: unknown;
  private?: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The entries of `v` whose values are strings, when `v` is an object. */
function stringEntries(v: unknown): Record<string, string> | undefined {
  if (!isObject(v)) return undefined;
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/**
 * A package.json, keeping each field the survey reads only when it has the type npm gives it. readJson
 * checks only that the text is JSON, and a fixture or a broken file can hold any value in any field.
 * Dependency lists keep their names whatever the values are, since the survey reads only the names.
 */
function readPackageJson(root: string, rel: string): PackageJson | undefined {
  const raw = readJson<unknown>(root, rel);
  if (!isObject(raw)) return undefined;
  const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const names = (v: unknown): Record<string, string> | undefined => (isObject(v) ? (v as Record<string, string>) : undefined);
  return {
    name: text(raw.name),
    main: text(raw.main),
    module: text(raw.module),
    exports: raw.exports,
    bin: typeof raw.bin === "string" ? raw.bin : stringEntries(raw.bin),
    scripts: stringEntries(raw.scripts),
    dependencies: names(raw.dependencies),
    devDependencies: names(raw.devDependencies),
    peerDependencies: names(raw.peerDependencies),
    engines: names(raw.engines),
    workspaces: raw.workspaces,
    private: raw.private === undefined ? undefined : Boolean(raw.private),
  };
}

const TEST_PATH = [
  /(^|\/)(__tests__|__test__|tests?|spec|specs|e2e|cypress|playwright|integration_tests)\//i,
  /\.(test|spec|e2e|cy)\.[a-z]+$/i,
  /(^|\/)test_[^/]+\.py$/,
  /_test\.(py|go|dart)$/,
  /(^|\/)tests?_[^/]+\//,
  /Tests?\.(swift|java|kt|cs)$/,
  /_spec\.rb$/,
  /(^|\/)benches?\//,
];

/** Directories that hold examples, test apps, docs sites, and tooling rather than the product. */
const AUX = /(^|\/)(examples?|samples?|demos?|fixtures?|testbeds?|[^/]*-testbed|[^/]*-benchmark|benchmarks?|playground|sandbox|e2e|tests?|spec|docs?|www|website|fuzz|scripts?|tools?|bridge|third_party|vendor)(\/|$)/i;

/**
 * Code-unit order on the lowercased paths, then on the paths as written. localeCompare follows the machine's locale,
 * so the same repo sorted differently on each machine. Case is folded first so that ties among equal-scoring files
 * break as they did before, alphabetically regardless of case.
 */
export function byCodeUnits(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether a path sits where tests and their support live. Not all of these files are tests; see countsAsTest. */
export function isTestFile(path: string): boolean {
  return TEST_PATH.some((re) => re.test(path));
}

/**
 * Words a formal-methods skill uses and other skills do not. "formal" and "Lean" alone are ordinary English: a skill
 * that keeps PR descriptions formal, or a sentence that starts with Lean, is not a formal check.
 */
const FORMAL_SKILL = /\bTLA\+|\bTLC\b|\b[Mm]odel[- ]check(ing|ers?|ed)?\b|\bKani\b|\bVerus\b|\bDafny\b|\bQuint\b|\bIsabelle\b|\bLean ?4\b|\bMathlib\b|\b[Ff]ormal(ly)? ([Vv]erif\w*|[Mm]ethods?|[Mm]odels?|[Ss]pec\w*|[Pp]roofs?)\b/;
/**
 * Whether a test file is named for determinism or a replay, judged by the words of its name: "replay" followed only by
 * test words. replay.test.ts, test_replay.py, testReplay.py, SimReplay.test.ts, and ReplayTests.cs are; a test of a
 * ReplayButton is not.
 */
function namesReplayTest(path: string): boolean {
  const base = basename(path);
  const words = base
    .slice(0, base.length - extname(base).length)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((w) => w.startsWith("determinis"))) return true;
  const at = words.findIndex((w) => w === "replay" || w === "replays");
  return at !== -1 && words.slice(at + 1).every((w) => /^(tests?|specs?)$/.test(w));
}

/** Strip // and /* *\/ comments and triple-quoted multiline string bodies while keeping single-line string literals and line breaks intact (for Gradle build files). */
function withoutSlashComments(text: string): string {
  const out = text.split("");
  let quote: string | undefined;
  let comment: "line" | "block" | undefined;
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (c === "\n") {
      if (comment === "line") comment = undefined;
      if (quote && quote.length === 1) quote = undefined;
      i++;
    } else if (comment === "block" && text.startsWith("*/", i)) {
      out[i] = out[i + 1] = " ";
      comment = undefined;
      i += 2;
    } else if (comment) {
      out[i++] = " ";
    } else if (quote) {
      const multiline = quote.length === 3;
      if (c === "\\" && text[i + 1] !== "\n") {
        if (multiline) out[i] = out[i + 1] = " ";
        i += 2;
      } else if (text.startsWith(quote, i)) {
        i += quote.length;
        quote = undefined;
      } else {
        if (multiline) out[i] = " ";
        i++;
      }
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      comment = text[i + 1] === "/" ? "line" : "block";
      out[i] = out[i + 1] = " ";
      i += 2;
    } else if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      quote = text.slice(i, i + 3);
      i += 3;
    } else if (c === '"' || c === "'") {
      quote = c;
      i++;
    } else i++;
  }
  return out.join("");
}

/** Strip XML comments <!-- ... --> while keeping line breaks intact (for pom.xml). */
function withoutXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * Find the 1-based line of a dependency matching `depRe` inside a Cargo.toml dependency table
 * (`[dependencies]`, `[dev-dependencies]`, `[build-dependencies]`, `[workspace.dependencies]`,
 * `[target.*.dependencies]`, or `[dependencies.<name>]`), ignoring `[features]` and comments.
 */
function cargoDependencyLine(toml: string, depNameRe: RegExp): number | undefined {
  const lines = withoutHashComments(toml).split("\n");
  let inDepTable = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) {
      const sec = header[1]!.trim();
      const targetPrefix = "(?:workspace\\.|target\\.(?:'[^']*'|\"[^\"]*\"|[^.\\]]+)\\.)?";
      const sub = new RegExp(`^${targetPrefix}(?:dev-|build-)?dependencies\\.([A-Za-z0-9_-]+)$`).exec(sec);
      if (sub && depNameRe.test(sub[1]!)) return i + 1;
      inDepTable = new RegExp(`^${targetPrefix}(?:dev-|build-)?dependencies$`).test(sec);
      continue;
    }
    if (!inDepTable) continue;
    const key = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (key && depNameRe.test(key[1]!)) return i + 1;
  }
  return undefined;
}

/**
 * Find the 1-based line where a Python manifest declares `mutmut` as a dependency or `[tool.mutmut]` config,
 * ignoring metadata fields such as `description`, `keywords`, `name`, or comments.
 */
function pythonMutmutLine(path: string, text: string): number | undefined {
  const lines = text.split("\n");
  const depSpec = /["']mutmut(?:\[[\w,\s-]*\])?\s*(?:==|>=|<=|~=|!=|<|>|;|@|["'])/i;
  if (/(^|\/)requirements[^/]*\.txt$/.test(path)) {
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*mutmut(?:\[[\w,\s-]*\])?\s*(?:==|>=|<=|~=|!=|<|>|;|@|$)/i.test(lines[i]!)) return i + 1;
    }
    return undefined;
  }
  if (/(^|\/)Pipfile$/.test(path)) {
    let inPkgs = false;
    for (let i = 0; i < lines.length; i++) {
      const h = /^\s*\[([^\]]+)\]/.exec(lines[i]!);
      if (h) {
        inPkgs = /^(?:packages|dev-packages)$/.test(h[1]!.trim());
        continue;
      }
      if (inPkgs && /^\s*mutmut\s*=/i.test(lines[i]!)) return i + 1;
    }
    return undefined;
  }
  if (/(^|\/)pyproject\.toml$/.test(path)) {
    let section = "";
    let inDepArray = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const h = /^\s*\[([^\]]+)\]/.exec(line);
      if (h) {
        section = h[1]!.trim();
        inDepArray = false;
        if (section === "tool.mutmut" || section.startsWith("tool.mutmut.")) return i + 1;
        continue;
      }
      // Poetry/PDM/uv table-style dependency sections: `mutmut = "^3"`
      if (/^tool\.(?:poetry(?:\.group\.[^.]+)?|pdm)\.(?:dev-)?dependencies$/.test(section)) {
        if (/^\s*mutmut\s*=/i.test(line)) return i + 1;
        continue;
      }
      // [project.optional-dependencies] and [dependency-groups]: every key holds a dependency list
      if (section === "project.optional-dependencies" || section === "dependency-groups") {
        if (depSpec.test(line)) return i + 1;
        continue;
      }
      // Inside [project], only `dependencies = [...]` is a dependency list (never `keywords`, `description`, `name`).
      if (section === "project") {
        if (/^\s*dependencies\s*=\s*\[/.test(line)) {
          if (depSpec.test(line)) return i + 1;
          inDepArray = !line.includes("]");
        } else if (inDepArray) {
          if (depSpec.test(line)) return i + 1;
          if (line.includes("]")) inDepArray = false;
        }
      }
    }
    return undefined;
  }
  // setup.cfg: INI-style requires blocks.
  if (/(^|\/)setup\.cfg$/.test(path)) {
    let inRequires = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const req = /^\s*(?:install_requires|tests_require|extras_require)\s*=(?!=)/.exec(line);
      if (req) {
        const rhs = line.slice(req[0].length).trim();
        if (/^mutmut(?:\[[\w,\s-]*\])?\s*(?:==|>=|<=|~=|!=|<|>|;|@|$)/i.test(rhs)) return i + 1;
        inRequires = rhs === "";
        continue;
      }
      if (inRequires) {
        if (/^\s*(?:\[|[a-z_][a-z0-9_-]*\s*=(?!=))/i.test(line)) {
          inRequires = false;
          continue;
        }
        if (/^\s*mutmut(?:\[[\w,\s-]*\])?\s*(?:==|>=|<=|~=|!=|<|>|;|@|$)/i.test(line)) return i + 1;
      }
    }
    return undefined;
  }
  // setup.py: track bracket/brace/paren nesting outside quoted strings across lines so `requests[socks]`
  // never closes the list early and `], keywords=["mutmut"]` after the closing delimiter is never scanned.
  let openDepth = 0;
  let openCh: "[" | "{" | "(" | undefined;
  const closeOf = { "[": "]", "{": "}", "(": ")" } as const;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let start = 0;
    if (openDepth === 0) {
      const req = /(?:^|[(,\s])(?:install_requires|tests_require|extras_require)\s*=(?!=)/.exec(line);
      if (!req) continue;
      let pos = req.index + req[0].length;
      while (pos < line.length && /\s/.test(line[pos]!)) pos++;
      const ch = line[pos];
      if (ch !== "[" && ch !== "{" && ch !== "(") continue;
      openCh = ch;
      openDepth = 1;
      start = pos + 1;
    }
    const closeCh = closeOf[openCh!];
    let quote: string | undefined;
    let end = line.length;
    for (let j = start; j < line.length; j++) {
      const c = line[j]!;
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = undefined;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === openCh) {
        openDepth += 1;
      } else if (c === closeCh) {
        openDepth -= 1;
        if (openDepth === 0) {
          end = j;
          break;
        }
      }
    }
    if (depSpec.test(line.slice(start, end))) return i + 1;
  }
  return undefined;
}

/**
 * A Python manifest's text with each comment cut: a # outside quotes, at a line's start or after a space, to the end
 * of the line. A # inside a string ("Issue # tracker") or a URL (pkg.tar.gz#egg=pkg) stays.
 */
function withoutHashComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let quote: string | undefined;
      for (let i = 0; i < line.length; i++) {
        const c = line[i]!;
        if (quote) {
          if (c === "\\") i++;
          else if (c === quote) quote = undefined;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

/** Folders of data and stand-ins next to tests, including whole sample repos kept as fixtures. */
const TEST_DATA_DIR = /(^|\/)(fixtures?|__fixtures__|testdata|test[-_]data|__snapshots__|__mocks__|mocks?)\//i;
const BENCH_DIR = /(^|\/)(benches|benchmarks?|bench)\//i;
/** File names (without the extension) of helpers, setup, and config next to tests. */
const TEST_SUPPORT_NAME = /^(helpers?|utils?|testutils?|test[-_]?(utils?|helpers?|setup)|support|setup([-_]?tests?)?|global[-_]?(setup|teardown)|teardown|conftest|__init__|common|mod|matchers|spec[-_]?helper|rails[-_]?helper)$|\.(config|setup)$/i;
const JS_TEST_NAME = /\.(test|spec|e2e|cy)\.[a-z]+$/i;
/**
 * Languages whose default runners pick tests by file name (pytest, RSpec and Minitest, flutter test, ExUnit,
 * PHPUnit). A file in a test folder without such a name is support. Elsewhere a file in a test folder that is not
 * named like support counts: XCTest, JUnit under Gradle, and .NET runners find tests by class or attribute, Go
 * suites such as Ginkgo keep specs in plain .go files, and Rust test crates keep tests in submodules.
 */
const TEST_NAME: Record<string, RegExp> = {
  // pytest collects test_*.py and *_test.py; unittest discovers test*.py.
  ".py": /^test[^/]*\.py$|_test\.py$/,
  ".rb": /(_spec|_test)\.rb$|^test_[^/]*\.rb$/,
  ".dart": /_test\.dart$/,
  ".exs": /_test\.exs$/,
  ".php": /Test\.php$/,
};
const TEST_DIR_SEGMENT = /(^|\/)(__tests__|__test__|tests?|tests?_[^/]+|spec|specs|e2e|cypress|playwright|integration_tests)\//i;

/** The path up to the first test folder, such as packages/a/test/. */
function testRoot(path: string): string | undefined {
  const m = TEST_DIR_SEGMENT.exec(path);
  return m ? path.slice(0, m.index + m[0].length) : undefined;
}

/**
 * Whether a file holds tests, not helpers, setup, config, or benchmarks. `suffixRoots` are test folders
 * whose JavaScript tests carry a .test or .spec suffix; there, a file without the suffix is support.
 */
function countsAsTest(path: string, suffixRoots: Set<string>): boolean {
  if (!isTestFile(path)) return false;
  const base = basename(path);
  const ext = extname(path);
  const stem = base.slice(0, base.length - ext.length);
  const named = TEST_NAME[ext];
  if (named) return named.test(base);
  if (JS_EXTS.includes(ext) && JS_TEST_NAME.test(base)) return true;
  if (/Tests?\.(swift|java|kt|cs)$|_test\.go$/.test(base)) return true;
  if (TEST_SUPPORT_NAME.test(stem) || BENCH_DIR.test(path)) return false;
  if (/(^|\/)__tests?__\//.test(path)) return true;
  const root = testRoot(path);
  return root !== undefined && !(JS_EXTS.includes(ext) && suffixRoots.has(root));
}

function isGeneratedOrMinified(path: string): boolean {
  return /\.min\.[a-z]+$|\.d\.ts$|\.generated\.|(^|\/)generated\/|\.pb\.go$|_pb2\.py$|(^|\/)migrations\//.test(path);
}

function depMatches(dep: string, sig: DepSignature): boolean {
  return sig.dep.endsWith("*") ? dep.startsWith(sig.dep.slice(0, -1)) : dep === sig.dep;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** lineOf for many matches in one text: the line starts are found once, then each lookup is a binary search. */
function lineFinder(text: string): (index: number) => number {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}


function findLine(text: string, pattern: RegExp): number | undefined {
  const m = pattern.exec(text);
  return m ? lineOf(text, m.index) : undefined;
}

/** Text with no character any shell acts on, spaces aside. */
const PLAIN_NAME = /^[A-Za-z0-9 _./:=@+,-]+$/;

/**
 * A folder, file, script, or binary name as one shell word, or undefined when the name holds a character any shell
 * acts on. Those names never go into a command: va runs a stored command in sh or cmd.exe, and cmd.exe ignores single
 * quotes, so a folder a contributor names x&node evil.js would run a program. A space is quoted.
 */
export function commandWord(name: string): string | undefined {
  if (!PLAIN_NAME.test(name)) return undefined;
  return name.includes(" ") ? `'${name}'` : name;
}

/**
 * The words in a path or a name, lowercased: split at anything that is not a letter or digit and at camelCase
 * boundaries. checkForUpdate gives check, for, update; src/dateUtils.ts gives src, date, utils, ts.
 */
export function wordsOf(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Whether a word in `text` starts with one of `tokens`. "date" finds dateUtils and dates, not update or candidate. */
export function hasWordStarting(text: string, tokens: readonly string[]): boolean {
  return wordsOf(text).some((w) => tokens.some((t) => w.startsWith(t)));
}

export function appSlug(name: string): string {
  return (
    name
      .replace(/^@[^/]+\//, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "app"
  );
}

/** `script` is a word from commandWord. */
function pmRun(pm: string | undefined, script: string): string {
  switch (pm) {
    case "pnpm":
      return `pnpm run ${script}`;
    case "yarn":
      return `yarn ${script}`;
    case "bun":
      return `bun run ${script}`;
    default:
      return script === "test" ? "npm test" : `npm run ${script}`;
  }
}

const NPM_INIT_TEST = /^echo\s+\\?["']?Error: no test specified\\?["']?\s*&&\s*exit 1$/;

/** Documentation and images: files a test does not run. */
const DOC_OR_MEDIA = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".pdf"]);
/** Root files that hold no code: licenses, notices, and git and editor settings. */
const ROOT_NOISE = /^((LICEN[CS]E|COPYING|NOTICE|AUTHORS|CONTRIBUTORS|CODEOWNERS|PATENTS)([._-].*)?|\.(gitignore|gitattributes|gitmodules|git-blame-ignore-revs|mailmap|editorconfig|prettierignore|eslintignore|dockerignore|npmignore))$/i;
/** Folders of CI and editor settings. They count only when they hold code. */
const SETTINGS_DIR = /^\.(github|gitlab|circleci|buildkite|vscode|idea|devcontainer|husky|changeset)$/;

/**
 * See Survey.codeGlobs. A folder counts unless every file in it is documentation or an image, since tests can run
 * scripts, SQL, and data the survey does not read as code. Root files count by extension, or by name when they
 * have none, leaving out docs, licenses, and git and editor settings.
 */
function codeGlobsOf(files: string[], isManifest: (f: string) => boolean): string[] {
  const dirs = new Set<string>();
  const rootGlobs = new Set<string>();
  for (const f of files) {
    const slash = f.indexOf("/");
    const ext = extname(f);
    if (slash === -1) {
      if ((DOC_OR_MEDIA.has(ext) && !isManifest(f)) || ROOT_NOISE.test(f)) continue;
      // The extension as written: extname lowercases it, and covers match case.
      rootGlobs.add(ext ? `*${f.slice(f.length - ext.length)}` : f);
      continue;
    }
    const dir = f.slice(0, slash);
    if (CODE_EXTS.has(ext) || isTestFile(f) || TEST_DATA_DIR.test(f) || (!DOC_OR_MEDIA.has(ext) && !SETTINGS_DIR.test(dir))) dirs.add(dir);
  }
  // Names go into a command an agent pastes into bash, zsh, PowerShell, or cmd.exe, and into globs, which have no
  // escape. Only plain names qualify: a folder named `x&node evil.js& rem x` would run a command in cmd.exe.
  if ([...dirs, ...rootGlobs].some((n) => !/^[A-Za-z0-9_.@+-]+$/.test(n.replace(/^\*(?=\.)/, "")))) return [];
  const byName = (a: string, b: string): number => byCodeUnits(a, b);
  return [...[...dirs].sort(byName).map((d) => `${d}/**`), ...[...rootGlobs].sort(byName)];
}

function classifyScript(name: string, body: string): RepoCommand["purpose"] {
  const n = name.toLowerCase();
  if (/e2e|playwright|cypress|integration/.test(n) || /\b(playwright test|cypress run|e2e run)\b/.test(body)) return "e2e";
  if (/^test|:test|^check$/.test(n) || /\b(vitest|jest|mocha|ava|node --test|pytest)\b/.test(body) && /test/.test(n)) return "test";
  if (/^(dev|serve|watch)(:|$)/.test(n)) return "dev";
  if (/^(start|preview)(:|$)/.test(n)) return "start";
  if (/^build(:|$)/.test(n)) return "build";
  if (/lint|format|prettier|eslint|biome/.test(n)) return "lint";
  if (/typecheck|type-check|tsc|types/.test(n)) return "typecheck";
  return "other";
}

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?![\[!]|include|define|if|pragma)|--|;;|""")/;
// Imports name a library; they do not use it. Multi-line imports are skipped to their closing line.
const IMPORT_LINE = /^\s*(import\b|export\s+(\*|\{[^}]*\})\s+from\b|from\s+[\w.]+\s+import\b|(pub\s+)?use\s+[\w:]|require\s*[("']|(const|let|var)\s+[\w{}, ]+=\s*require\s*\(|#include\b|using\s+[\w.]+\s*;|extern\s+crate\b)/;
const TRIPLE_QUOTE = /"""|'''/g;

/** Lines that are code: not comments, docstrings, or imports. */
function codeLines(text: string): { line: string; index: number }[] {
  const out: { line: string; index: number }[] = [];
  const lines = text.split("\n");
  let block: "comment" | "docstring" | "import" | undefined;
  let importEnd = /;/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    if (block === "comment") {
      if (t.includes("*/")) block = undefined;
      continue;
    }
    if (block === "docstring") {
      if ((t.match(TRIPLE_QUOTE) ?? []).length % 2 === 1) block = undefined;
      continue;
    }
    if (block === "import") {
      if (importEnd.test(t)) block = undefined;
      continue;
    }
    if (t.startsWith("/*") && !t.includes("*/")) {
      block = "comment";
      continue;
    }
    if (/^[rbuf]?("""|''')/i.test(t) && (t.match(TRIPLE_QUOTE) ?? []).length % 2 === 1) {
      block = "docstring";
      continue;
    }
    if (IMPORT_LINE.test(line)) {
      if (/^(import|export)\b.*\{[^}]*$/.test(t)) [block, importEnd] = ["import", /\}/];
      else if (/^import\s*\($/.test(t)) [block, importEnd] = ["import", /^\)/];
      else if (/^(pub\s+)?use\b/.test(t) && !t.endsWith(";")) [block, importEnd] = ["import", /;\s*$/];
      continue;
    }
    if (line.length > 400 || COMMENT_LINE.test(line)) continue;
    out.push({ line, index: i });
  }
  return out;
}

function scanSignals(
  text: string,
  signals: { signal: string; pattern: RegExp; weight: number; exts?: string[] }[],
  ext = "",
): { score: number; hits: Signal[]; distinct: number } {
  const counts = new Map<string, number>();
  const hits: Signal[] = [];
  const active = signals.filter((s) => !s.exts || s.exts.includes(ext));
  for (const { line, index: i } of codeLines(text)) {
    for (const s of active) {
      if (s.pattern.test(line)) {
        const c = (counts.get(s.signal) ?? 0) + 1;
        counts.set(s.signal, c);
        if (c <= 2) hits.push({ signal: s.signal, line: i + 1, text: line.trim().slice(0, 140) });
      }
    }
  }
  let score = 0;
  for (const s of active) score += s.weight * Math.min(counts.get(s.signal) ?? 0, 3);
  return { score, hits, distinct: counts.size };
}

const JS_EXTS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"];
const SLASH_COMMENTS = new Set([...JS_EXTS, ".java", ".kt", ".kts", ".scala", ".cs", ".swift", ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".m", ".mm", ".dart", ".zig", ".php", ".sol"]);
const HASH_COMMENTS = new Set([".py", ".rb", ".ex", ".exs"]);
/** String openers per language, longest first. Unlisted languages get double and single quotes. */
const QUOTES: Record<string, string[]> = {
  ".py": ['"""', "'''", '"', "'"],
  ".go": ['"', "'", "`"],
  ".rs": ['"'],
  ".dart": ['"""', "'''", '"', "'"],
  ...Object.fromEntries(JS_EXTS.map((e) => [e, ['"', "'", "`"]])),
  ...Object.fromEntries([".java", ".kt", ".kts", ".scala", ".swift", ".cs", ".ex", ".exs"].map((e) => [e, ['"""', '"', "'"]])),
};
const MULTILINE_QUOTES = new Set(['"""', "'''", "`"]);

/**
 * The text with string contents and comments blanked out, line breaks kept, and for each line whether it starts in
 * code. Test files that check a tool like this one hold other repos' code as strings; only code counts as use.
 * An unclosed single-line string ends at the line break, so a misread quote cannot hide more than one line.
 */
function codeOnly(text: string, ext: string): { code: string; startsInCode: boolean[] } {
  const out = text.split("");
  const startsInCode = [true];
  const opens = QUOTES[ext] ?? ['"', "'"];
  const slash = SLASH_COMMENTS.has(ext);
  const hash = HASH_COMMENTS.has(ext);
  let close: string | undefined;
  let multiline = false;
  let escapes = true;
  let comment: "line" | "block" | undefined;
  let blockDepth = 0;
  const nestedBlockComments = ext === ".rs" || ext === ".swift";
  // For a JavaScript regex scan: positions known to reach the line's end unclosed, outside [0] and inside [1] a class.
  let deadEnd: [Uint8Array, Uint8Array] | undefined;
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (c === "\n") {
      if (comment === "line") comment = undefined;
      if (close && !multiline) close = undefined;
      startsInCode.push(!close && !comment);
      i++;
    } else if (comment === "block" && nestedBlockComments && text.startsWith("/*", i)) {
      out[i] = out[i + 1] = " ";
      blockDepth += 1;
      i += 2;
    } else if (comment === "block" && text.startsWith("*/", i)) {
      out[i] = out[i + 1] = " ";
      blockDepth -= 1;
      if (blockDepth <= 0) comment = undefined;
      i += 2;
    } else if (comment) {
      out[i++] = " ";
    } else if (close) {
      if (escapes && c === "\\" && text[i + 1] !== "\n") {
        out[i] = out[i + 1] = " ";
        i += 2;
      } else if (text.startsWith(close, i)) {
        i += close.length;
        close = undefined;
      } else out[i++] = " ";
    } else if (slash && c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      comment = text[i + 1] === "/" ? "line" : "block";
      if (comment === "block") blockDepth = 1;
      out[i] = out[i + 1] = " ";
      i += 2;
    } else if (hash && c === "#") {
      comment = "line";
      out[i++] = " ";
    } else if (ext === ".rs" && c === "'") {
      // Rust character/byte literals such as '"' or '\'' must not let their inner quote open a string,
      // while lifetimes such as 'a stay untouched.
      const charLit = /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|[^'\n])|[^'\\\n])'/.exec(text.slice(i, i + 16));
      if (charLit) {
        for (let k = i + 1; k < i + charLit[0].length - 1; k++) out[k] = " ";
        i += charLit[0].length;
      } else {
        i++;
      }
    } else if (c === "/" && JS_EXTS.includes(ext) && regexMayStart(out, i)) {
      // A regex literal: a quote or backtick inside it does not open a string. Each step depends only on the position
      // and whether the scan is inside a character class, so a state once seen to reach the line's end unclosed is
      // remembered, and a later scan that reaches it stops. A line of slashes that never close then costs linear time.
      deadEnd ??= [new Uint8Array(text.length + 1), new Uint8Array(text.length + 1)];
      let j = i + 1;
      let inClass = 0;
      let closed = false;
      const seen: number[] = [];
      for (; j < text.length && text[j] !== "\n"; j++) {
        if (deadEnd[inClass]![j]) break;
        seen.push(inClass ? -j - 1 : j);
        if (text[j] === "\\") j++;
        else if (text[j] === "[") inClass = 1;
        else if (text[j] === "]") inClass = 0;
        else if (text[j] === "/" && !inClass) {
          closed = true;
          break;
        }
      }
      if (closed) {
        for (let k = i + 1; k < j; k++) out[k] = " ";
        i = j + 1;
      } else {
        for (const p of seen) deadEnd[p < 0 ? 1 : 0]![p < 0 ? -p - 1 : p] = 1;
        i++;
      }
    } else {
      const raw =
        ext === ".rs" && (c === "r" || c === "b" || c === "c") && !/\w/.test(text[i - 1] ?? "")
          ? /^(?:b|c)?r(#*)"/.exec(text.slice(i, i + 13))
          : null;
      const q = raw ? undefined : opens.find((o) => text.startsWith(o, i));
      if (raw) {
        [close, multiline, escapes] = [`"${raw[1]}`, true, false];
        i += raw[0].length;
      } else if (q) {
        [close, multiline, escapes] = [q, MULTILINE_QUOTES.has(q) || ext === ".rs", !(ext === ".go" && q === "`")];
        i += q.length;
      } else i++;
    }
  }
  return { code: out.join(""), startsInCode };
}

/** Words after which a slash starts a regex literal rather than a division. */
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await", "throw", "delete", "new", "instanceof"]);

/** Whether a slash at `i`, in code already scanned into `out`, can start a regex literal. */
function regexMayStart(out: string[], i: number): boolean {
  let k = i - 1;
  while (k >= 0 && /\s/.test(out[k]!)) k--;
  if (k < 0) return true;
  const p = out[k]!;
  // Not after < or >: in JSX, </div> is a closing tag and <a>/docs</a> is text.
  if (/[(,=:[!&|?{};+\-*%~^]/.test(p)) return true;
  if (!/\w/.test(p)) return false;
  let w = k;
  while (w > 0 && /\w/.test(out[w - 1]!)) w--;
  return REGEX_AFTER_WORD.has(out.slice(w, k + 1).join(""));
}

/** The 1-based lines of a Go file's import declarations. A package path elsewhere is data, not an import. */
function goImportLines(text: string): Set<number> {
  const lines = new Set<number>();
  let block = false;
  // `import` alone on its line: the parenthesis or the path comes on a later line.
  let pending = false;
  text.split("\n").forEach((line, k) => {
    if (block) {
      lines.add(k + 1);
      if (/^\s*\)/.test(line)) block = false;
    } else if (/^\s*(import\s*)?\(/.test(line) && (pending || /^\s*import/.test(line))) {
      lines.add(k + 1);
      block = !/\)\s*(\/\/.*)?$/.test(line.replace(/^\s*(import\s*)?\(/, ""));
      pending = false;
    } else if (/^\s*import\s*(\/\/.*)?$/.test(line)) {
      lines.add(k + 1);
      pending = true;
    } else if (/^\s*import\s+\S/.test(line) || (pending && /^\s*(\w+\s+|[._]\s+)?"/.test(line))) {
      lines.add(k + 1);
      pending = false;
    } else if (pending && line.trim() !== "") pending = false;
  });
  return lines;
}

/** Tools a test file imports. Each pattern must start a line of code in a file of the tool's own language. */
const TEST_IMPORTS: { exts: string[]; pattern: RegExp; label: string }[] = [
  { exts: JS_EXTS, pattern: /^[ \t]*(?:import\b[^;'"]*?\bfrom\s*|import\s*|(?:const|let|var)\s+[^=\n]+=\s*require\(\s*)["'](?:npm:)?(?:fast-check|@fast-check\/[\w-]+)(?:@[^"'/]*)?(?:\/[^"']*)?["']/gm, label: "fast-check (property-based)" },
  { exts: [".py"], pattern: /^[ \t]*(?:from\s+hypothesis(?:\.\w+)*\s+import\b|import\s+hypothesis\b)/gm, label: "Hypothesis (property-based)" },
  { exts: [".rs"], pattern: /^[ \t]*(?:use\s+proptest\b|proptest!\s*\{|extern\s+crate\s+proptest\b)/gm, label: "proptest (property-based)" },
  { exts: [".rs"], pattern: /^[ \t]*(?:use\s+quickcheck\b|#\[quickcheck\]|extern\s+crate\s+quickcheck\b)/gm, label: "quickcheck (property-based)" },
  { exts: [".go"], pattern: /^[ \t]*(?:import\s+)?(?:\w+\s+)?"pgregory\.net\/rapid"/gm, label: "rapid (property-based)" },
  { exts: [".go"], pattern: /^[ \t]*(?:import\s+)?(?:\w+\s+)?"github\.com\/leanovate\/gopter[\w/]*"/gm, label: "gopter (property-based)" },
  { exts: [".go"], pattern: /^[ \t]*(?:import\s+)?(?:\w+\s+)?"testing\/quick"/gm, label: "testing/quick (property-based)" },
  { exts: [".java", ".kt"], pattern: /^[ \t]*import\s+net\.jqwik\./gm, label: "jqwik (property-based)" },
  { exts: [".kt"], pattern: /^[ \t]*import\s+io\.kotest\.property\./gm, label: "Kotest property (property-based)" },
  { exts: [".swift"], pattern: /^import XCTest\b/gm, label: "XCTest" },
  { exts: [".swift"], pattern: /^import Testing\b/gm, label: "Swift Testing" },
];

/** Calls a test file makes, matched only in code. */
const TEST_CALLS: { exts: string[]; pattern: RegExp; label: string }[] = [
  { exts: JS_EXTS, pattern: /\btoHaveScreenshot\(|\btoMatchSnapshot\(/, label: "screenshot or snapshot assertions" },
  { exts: [".go"], pattern: /^func Fuzz\w+\(/m, label: "Go native fuzzing" },
];

/** The bodies of every TOML table with this header, such as `[package]` or `[[bin]]`, up to the next header line. */
function tomlTables(text: string, header: string): string[] {
  const out: string[] = [];
  let current: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      if (current) out.push(current.join("\n"));
      current = line.trim().startsWith(header) && line.trim().slice(header.length).trim().replace(/#.*/, "") === "" ? [] : undefined;
    } else current?.push(line);
  }
  if (current) out.push(current.join("\n"));
  return out;
}

/** The interpreter a script's shebang names, with its arguments, when it is not Node: `bun`, `deno run -A`, `tsx`. */
function shebangCommand(text: string): string | undefined {
  const m = /^#!\s*(\S+)([^\r\n]*)/.exec(text);
  if (!m) return undefined;
  let words = [m[1]!, ...m[2]!.trim().split(/\s+/).filter(Boolean)];
  if (/(^|\/)env$/.test(words[0]!)) words = words.slice(1);
  if (words[0] === "-S") words = words.slice(1);
  const bin = words[0]?.split("/").pop();
  if (!bin || bin === "node") return undefined;
  return [bin, ...words.slice(1)].join(" ");
}

/**
 * Functions a JavaScript or TypeScript file exports by name without `export function`: through
 * module.exports = { ... }, exports.name = ..., module.exports = name, or an ES export list. Each comes
 * with the 0-based line that declares it as a function, so a plain value such as a config object is left out.
 */
function listedExports(text: string, lines: string[]): { fn: string; line: number }[] {
  if (!/\bexports\b|^\s*export\s*\{/m.test(text)) return [];
  const names: string[] = [];
  for (const m of text.matchAll(/^\s*(?:module\.)?exports\.(\w+)\s*=/gm)) names.push(m[1]!);
  for (const m of text.matchAll(/^\s*module\.exports\s*=\s*(\w+)\s*;?\s*$/gm)) names.push(m[1]!);
  const lists = [...text.matchAll(/^\s*module\.exports\s*=\s*\{([^}]*)\}/gm), ...text.matchAll(/^\s*export\s*\{([^}]*)\}(?!\s*from\b)/gm)];
  for (const m of lists) {
    for (const part of m[1]!.split(",")) {
      // tax, tax: computeTax, or tax as salesTax: the local name is the one declared in this file.
      const local = /^\s*(\w+)\s*(?:$|:\s*(\w+)\s*$|as\s+\w+\s*$)/.exec(part);
      if (local) names.push(local[2] ?? local[1]!);
    }
  }
  // Every function declaration, read once: function tax(, const tax = (...) =>, exports.tax = function.
  const declared = new Map<string, number>();
  const decl = /^\s*(?:async\s+)?function\s*\*?\s*(\w+)\s*\(|^\s*(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)|^\s*(?:module\.)?exports\.(\w+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/;
  lines.forEach((l, i) => {
    const m = decl.exec(l);
    const fn = m?.[1] ?? m?.[2] ?? m?.[3];
    if (fn && !declared.has(fn)) declared.set(fn, i);
  });
  const out: { fn: string; line: number }[] = [];
  for (const fn of new Set(names)) {
    const line = declared.get(fn);
    if (line !== undefined) out.push({ fn, line });
  }
  return out;
}

/** The end of a surface's claim when every piece of its evidence sits in examples, test apps, or tooling. */
/** The survey's claim for a ./verify.sh at the repo root, the gate that runs every check without va. */
export const GATE_SCRIPT = "gate script at the repo root";

export const AUX_ONLY = " (only in examples, test apps, or tooling)";

/** A function that takes a request and a response, or Koa's context and next: a route handler or middleware, not pure logic. */
const REQUEST_HANDLER = /\(\s*(?:err\w*\s*,\s*)?req\w*\s*,\s*res\w*\b|\(\s*ctx\s*,\s*next\s*\)/;

/** Folders at the repo root whose index.html a server or static host serves as the app's own page. */
const SERVED_DIR = /^(public|static|www|web)\/index\.html$/;

export function surveyRepo(rootInput: string, opts: { maxWalkFiles?: number } = {}): Survey {
  const root = resolve(rootInput);
  const maxWalk = opts.maxWalkFiles ?? MAX_WALK_FILES;
  const listing = listRepoFiles(root, maxWalk);
  const files = listing.files;
  const fileSet = new Set(files);
  const unknowns: string[] = [];
  if (listing.gitError) {
    unknowns.push(
      `git could not list the files (${listing.gitError}), so the survey walked the folder without .gitignore${listing.truncated ? ` and read only the first ${maxWalk.toLocaleString("en-US")} files` : ""}. Fix the repository (git status shows the problem) and survey again.`,
    );
  } else if (listing.truncated) {
    unknowns.push(
      `This folder is not a git repository and has more than ${maxWalk.toLocaleString("en-US")} files, so the survey read only the first ${maxWalk.toLocaleString("en-US")} it found. Run it on the project's own folder or inside its git repository, where it reads every file.`,
    );
  }

  // Git
  let gitRepo: boolean;
  try {
    gitRepo = isGitRepo(root);
  } catch (e) {
    if (!(e instanceof GitReadError)) throw e;
    gitRepo = true; // a repository git fails on: the reads below say what is unknown
  }
  const git: Survey["git"] = { isRepo: gitRepo };
  if (gitRepo) {
    git.head = headCommit(root);
    git.branch = currentBranch(root);
    git.remote = remoteUrl(root);
    try {
      git.dirtyFiles = dirtyFiles(root).length;
    } catch (e) {
      if (!(e instanceof GitReadError)) throw e;
      unknowns.push(`git ${e.command} failed (${e.reason}), so the number of uncommitted files is unknown, and drift and affected cannot rule out a change until it works.`);
    }
  } else {
    unknowns.push("Not a git repository. Fail-first checks against a ref, affected checks, and drift need git.");
  }

  // Alloy shares .als with Ableton Live sets, which are gzip files. Only text that declares Alloy signatures,
  // predicates, facts, or assertions counts. The pattern stays on one line, so a file of blank lines is linear.
  const alloyFiles = new Set(files.filter((f) => extname(f) === ".als").slice(0, 200).filter((f) => /^[ \t]*(((abstract|lone|one|some|private|var)[ \t]+)*sig|pred|fact|assert|fun|run|check)\b/m.test(readText(root, f, 256 * 1024) ?? "")));

  // Languages
  const langCounts = new Map<string, number>();
  for (const f of files) {
    const lang = LANGUAGE_BY_EXT[extname(f)];
    if (lang === "Alloy" && !alloyFiles.has(f)) continue;
    if (lang) langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
  }
  const languages = [...langCounts.entries()]
    .map(([name, count]) => ({ name, files: count }))
    .sort((a, b) => b.files - a.files);

  // Manifests
  const manifestPattern =
    /(^|\/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.py|setup\.cfg|Pipfile|Cargo\.toml|go\.mod|Package\.swift|pubspec\.yaml|build\.gradle(\.kts)?|pom\.xml|Gemfile|mix\.exs|composer\.json|deno\.jsonc?|[^/]+\.gemspec|[^/]+\.csproj|[^/]+\.xcodeproj\/project\.pbxproj)$/;
  const manifests = files
    .filter((f) => manifestPattern.test(f) && f.split("/").length <= 4)
    .sort((a, b) => a.split("/").length - b.split("/").length || byCodeUnits(a, b));

  let packageManager: string | undefined;
  if (fileSet.has("pnpm-lock.yaml")) packageManager = "pnpm";
  else if (fileSet.has("yarn.lock")) packageManager = "yarn";
  else if (fileSet.has("bun.lockb") || fileSet.has("bun.lock")) packageManager = "bun";
  else if (fileSet.has("package-lock.json") || fileSet.has("package.json")) packageManager = "npm";
  else if (fileSet.has("uv.lock")) packageManager = "uv";
  else if (fileSet.has("poetry.lock")) packageManager = "poetry";
  else if (fileSet.has("Cargo.toml")) packageManager = "cargo";
  else if (fileSet.has("go.mod")) packageManager = "go";

  const frameworks: Fact[] = [];
  const testFrameworks: Fact[] = [];
  const verification: Fact[] = [];
  const surfaceEvidence = new Map<SurfaceKind, { claims: string[]; evidence: (Evidence & { inferred: boolean })[] }>();
  const addSurface = (kind: SurfaceKind, claim: string, evidence: Evidence, inferred = false): void => {
    const cur = surfaceEvidence.get(kind) ?? { claims: [], evidence: [] };
    if (!cur.claims.includes(claim)) cur.claims.push(claim);
    if (cur.evidence.length < 12) cur.evidence.push({ ...evidence, inferred });
    surfaceEvidence.set(kind, cur);
  };
  const addFact = (list: Fact[], fact: Fact): void => {
    const existing = list.find((f) => f.claim === fact.claim);
    if (existing) {
      if (existing.evidence.length < 3) existing.evidence.push(...fact.evidence.slice(0, 3 - existing.evidence.length));
    } else list.push(fact);
  };

  const commands: RepoCommand[] = [];
  // How the shipped program starts. Entry points in examples, fuzz targets, and tooling folders are not the product.
  // The one declared nearest the root comes first: lazygit's `go run .` before its helper commands under cmd/.
  const launches: (RepoCommand & { depth: number })[] = [];
  const addLaunch = (from: string, name: string, command: string, source: string): void => {
    if (AUX.test(dirname(from)) || launches.some((l) => l.command === command)) return;
    launches.push({ name, command, purpose: "launch", source, depth: from.split("/").length });
  };
  const pyRun = (script: string): string => (packageManager === "uv" ? `uv run ${script}` : packageManager === "poetry" ? `poetry run ${script}` : script);
  const pyInstallNote = (): string => (packageManager === "uv" || packageManager === "poetry" ? "" : "; install the package first (pip install -e .)");

  // Browser extension manifests, found first so a UI framework inside an extension counts toward the extension.
  const extensionManifests: { path: string; line?: number }[] = [];
  // A manifest in a test fixture or an example is not the product.
  for (const f of files.filter((x) => basename(x) === "manifest.json" && !isTestFile(x) && !TEST_DATA_DIR.test(x) && !AUX.test(dirname(x))).slice(0, 10)) {
    const text = readText(root, f);
    if (text && /"manifest_version"\s*:/.test(text)) extensionManifests.push({ path: f, line: findLine(text, /"manifest_version"/) });
  }
  // A manifest belongs to the nearest package.json folder above it, so one in packages/ext does not make the root
  // package an extension.
  const packageDirs = manifests.filter((m) => basename(m) === "package.json").map(dirname);
  const ownerOf = (path: string): string => packageDirs.filter((d) => !d || path.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0] ?? "";
  const insideExtension = (pkgDir: string): boolean => extensionManifests.some((m) => ownerOf(m.path) === pkgDir);

  // npm packages
  // Read at most 25 package.json files, product packages before examples and tooling.
  const packageJsons = manifests
    .filter((m) => basename(m) === "package.json")
    .sort((a, b) => Number(AUX.test(dirname(a))) - Number(AUX.test(dirname(b))))
    .slice(0, 25);
  let rootPkg: PackageJson | undefined;
  const workspaceRoot =
    fileSet.has("pnpm-workspace.yaml") || fileSet.has("lerna.json") || Boolean(readPackageJson(root, "package.json")?.workspaces);
  for (const pj of packageJsons) {
    const pkg = readPackageJson(root, pj);
    if (!pkg) continue;
    if (pj === "package.json") rootPkg = pkg;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    // A workspace root's dev dependencies are tooling shared by its packages, not what the repo ships. A published
    // package's peer and dev dependencies are what it plugs into or tests against, so they do not say what it is.
    // main alone does not mark a published library: Electron apps set it and keep electron in devDependencies.
    const published = Boolean(pkg.module || pkg.exports) && !pkg.private;
    const toolingOnly = (dep: string): boolean =>
      !(dep in (pkg.dependencies ?? {})) && ((pj === "package.json" && workspaceRoot && dep in (pkg.devDependencies ?? {})) || published);
    // A web UI framework inside an Electron, Tauri, or React Native package renders that app; it is not a web app.
    const shell = NPM_FRAMEWORKS.find((sig) => (sig.surface === "desktop" || sig.surface === "mobile") && Object.keys(deps).some((d) => depMatches(d, sig)));
    for (const dep of Object.keys(deps)) {
      for (const sig of NPM_FRAMEWORKS) {
        if (depMatches(dep, sig) && !toolingOnly(dep)) {
          addFact(frameworks, { kind: "observed", claim: sig.label, evidence: [{ path: pj, note: `depends on ${dep}` }] });
          if (sig.surface === "web-ui" && shell) addSurface(shell.surface!, `${sig.label} UI inside ${shell.label}`, { path: pj, note: `depends on ${dep}` });
          else if (sig.surface === "web-ui" && insideExtension(dirname(pj))) {
            addSurface("extension", `${sig.label} UI inside a browser extension`, { path: pj, note: `depends on ${dep}` });
          } else if (sig.surface) addSurface(sig.surface, `${sig.label} dependency`, { path: pj, note: `depends on ${dep}` });
        }
      }
      for (const sig of NPM_TEST_TOOLS) {
        if (depMatches(dep, sig)) {
          addFact(testFrameworks, { kind: "observed", claim: sig.label, evidence: [{ path: pj, note: `depends on ${dep}` }] });
        }
      }
    }
    // A private package inside a workspace cannot be installed by users, so its bin is usually internal tooling.
    if (pkg.bin) addSurface("cli", "package declares a bin", { path: pj, note: "bin field" }, Boolean(pkg.private) && pj !== "package.json");
    if (pkg.bin && (!pkg.private || pj === "package.json")) {
      const bins = typeof pkg.bin === "string" ? { [(pkg.name ?? "bin").replace(/^@[^/]+\//, "")]: pkg.bin } : pkg.bin;
      for (const [bin, target] of Object.entries(bins).slice(0, 3)) {
        const path = [dirname(pj), target.replace(/^\.\//, "")].filter(Boolean).join("/");
        const built = fileSet.has(path) ? "" : "; build first";
        // A bin runs under the interpreter its shebang names (bun, deno, tsx), not always Node.
        const runtime = fileSet.has(path) ? shebangCommand(readText(root, path, 4096) ?? "") : undefined;
        const pathWord = commandWord(/\.[cm]?js$/.test(path) || runtime ? path : `./${path}`);
        if (pathWord === undefined || (runtime !== undefined && !PLAIN_NAME.test(runtime))) continue;
        const command = runtime ? `${runtime} ${pathWord}` : /\.[cm]?js$/.test(path) ? `node ${pathWord}` : pathWord;
        addLaunch(pj, `bin:${bin}`, command, `${pj} bin.${bin} = ${target}${built}`);
      }
    }
    if (pkg.engines?.vscode) addSurface("extension", "VS Code extension", { path: pj, note: "engines.vscode" });
    if ((pkg.main || pkg.module || pkg.exports) && !pkg.private) {
      addSurface("library", "package exports a module", { path: pj, note: "main/module/exports field" }, true);
    }
    const scripts = pkg.scripts ?? {};
    const prefix = dirname(pj);
    for (const [name, body] of Object.entries(scripts)) {
      if (pj !== "package.json" && packageJsons.length > 6) continue;
      // npm init's placeholder fails on purpose; it is not a test suite.
      if (NPM_INIT_TEST.test(body.trim())) continue;
      const script = commandWord(name);
      const dir = prefix ? commandWord(prefix) : "";
      if (script === undefined || dir === undefined) continue;
      const base = pmRun(packageManager, script);
      commands.push({
        name: prefix ? `${prefix}:${name}` : name,
        command: prefix ? `(cd ${dir} && ${base})` : base,
        purpose: classifyScript(name, body),
        source: `${pj} scripts.${name}: ${body.slice(0, 120)}`,
      });
      if (/node --test/.test(body)) {
        addFact(testFrameworks, { kind: "observed", claim: "node:test", evidence: [{ path: pj, note: `scripts.${name}` }] });
      }
    }
  }

  // Other manifests
  for (const m of manifests) {
    if (basename(m) === "package.json") continue;
    const raw = readText(root, m);
    if (!raw) continue;
    // A comment in a Python manifest names no dependency. Cutting it keeps line numbers.
    const text = PY_MANIFEST.test(m) ? withoutHashComments(raw) : raw;
    for (const sig of MANIFEST_SIGNATURES) {
      if (!sig.file.test(m)) continue;
      const line = findLine(text, sig.pattern);
      if (line === undefined) continue;
      const ev: Evidence = { path: m, line, note: sig.label };
      addFact(sig.test ? testFrameworks : frameworks, { kind: "observed", claim: sig.label, evidence: [ev] });
      if (sig.surface) addSurface(sig.surface, `${sig.label} in ${basename(m)}`, ev);
    }
    if (PY_MANIFEST.test(m)) {
      const mutmutLine = pythonMutmutLine(m, text);
      if (mutmutLine !== undefined) {
        addFact(testFrameworks, { kind: "observed", claim: "mutmut (mutation testing)", evidence: [{ path: m, line: mutmutLine, note: "mutmut (mutation testing)" }] });
      }
    }
    if (/(^|\/)Cargo\.toml$/.test(m)) {
      const toml = withoutHashComments(raw);
      const verusLine = cargoDependencyLine(toml, /^(?:vstd|verus_builtin|verus_builtin_macros)$/);
      if (verusLine !== undefined) {
        addFact(verification, { kind: "observed", claim: "Verus dependency in Cargo.toml", evidence: [{ path: m, line: verusLine, note: "Verus dependency in Cargo.toml" }] });
      }
      const mutantsLine = findLine(toml, /^\s*\[package\.metadata\.mutants\]/m) ?? cargoDependencyLine(toml, /^cargo-mutants$/);
      if (mutantsLine !== undefined) {
        addFact(testFrameworks, { kind: "observed", claim: "cargo-mutants (mutation testing)", evidence: [{ path: m, line: mutantsLine, note: "cargo-mutants (mutation testing)" }] });
      }
    }
    if (/(^|\/)build\.gradle(\.kts)?$/.test(m)) {
      const gradle = withoutSlashComments(raw);
      const pitLine = findLine(
        gradle,
        /^\s*(?:plugins\s*\{\s*)?(?:id\s*(?:\(\s*)?["']info\.solidsoft\.pitest["']|apply\s+plugin\s*:\s*["']info\.solidsoft\.pitest["'])|^\s*(?:classpath|implementation|testImplementation|runtimeOnly|testRuntimeOnly|compileOnly|api)\s*(?:\(\s*)?["'](?:org\.pitest:pitest[\w-]*|info\.solidsoft\.gradle\.pitest:gradle-pitest-plugin)(?::[^"']*)?["']/m,
      );
      if (pitLine !== undefined) {
        addFact(testFrameworks, { kind: "observed", claim: "PIT (mutation testing)", evidence: [{ path: m, line: pitLine, note: "PIT (mutation testing)" }] });
      }
    }
    if (/(^|\/)pom\.xml$/.test(m)) {
      const pom = withoutXmlComments(raw);
      const pitLine = findLine(pom, /<groupId>\s*org\.pitest\s*<\/groupId>|<artifactId>\s*pitest-maven\s*<\/artifactId>/);
      if (pitLine !== undefined) {
        addFact(testFrameworks, { kind: "observed", claim: "PIT (mutation testing)", evidence: [{ path: m, line: pitLine, note: "PIT (mutation testing)" }] });
      }
    }
    if (/pyproject\.toml$/.test(m)) {
      const line = findLine(text, /^\[(project\.scripts|tool\.poetry\.scripts)\]/m);
      if (line) addSurface("cli", "Python package declares console scripts", { path: m, line });
      else addSurface("library", "Python package", { path: m }, true);
      const table = /^\[(project\.scripts|tool\.poetry\.scripts)\][^\S\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text);
      // TOML keys may be bare or quoted, and values may use double or single quotes.
      for (const e of table?.[2]?.matchAll(/^\s*(["']?)([\w.-]+)\1\s*=\s*(["'])([^"'\n]+)\3/gm) ?? []) {
        addLaunch(m, `script:${e[2]}`, pyRun(e[2]!), `${m} [${table![1]}] ${e[2]} = "${e[4]}"${pyInstallNote()}`);
      }
    }
    if (/setup\.(py|cfg)$/.test(m)) {
      const line = findLine(text, /console_scripts/);
      if (line) addSurface("cli", "Python package declares console scripts", { path: m, line });
      const block = /console_scripts['"]?\s*[=:]\s*\[?([\s\S]*?)(?:\]|\n\S|\n\s*\n|(?![\s\S]))/.exec(text)?.[1] ?? "";
      for (const e of block.matchAll(/([\w.-]+)\s*=\s*([\w.]+:[\w.]+)/g)) addLaunch(m, `script:${e[1]}`, pyRun(e[1]!), `${m} console_scripts ${e[1]} = ${e[2]}${pyInstallNote()}`);
    }
    if (/Cargo\.toml$/.test(m)) {
      const bin = findLine(text, /^\[\[bin\]\]/m);
      if (bin) addSurface("cli", "Cargo declares a binary", { path: m, line: bin }, true);
      const dir = dirname(m);
      const crate = tomlTables(text, "[package]")[0]?.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1];
      // A crate below the root runs by its manifest path: -p only finds packages of a workspace at the root.
      const manifestWord = dir ? commandWord(m) : "";
      const manifestFlag = manifestWord ? ` --manifest-path ${manifestWord}` : "";
      const bins = tomlTables(text, "[[bin]]").flatMap((block) => {
        const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(block)?.[1];
        const features = [.../^\s*required-features\s*=\s*\[([^\]]*)\]/m.exec(block)?.[1]?.matchAll(/["']([^"']+)["']/g) ?? []].map((f) => f[1]!);
        return name ? [{ name, features }] : [];
      });
      for (const b of manifestWord === undefined ? [] : bins.slice(0, 3)) {
        const binWord = commandWord(b.name);
        const features = b.features.length ? commandWord(b.features.join(",")) : "";
        if (binWord === undefined || features === undefined) continue;
        addLaunch(m, `cargo:${b.name}`, `cargo run${manifestFlag} --bin ${binWord}${features ? ` --features ${features}` : ""} --`, `${m} [[bin]] ${b.name}`);
      }
      if (manifestWord !== undefined && !bins.length && fileSet.has([dir, "src/main.rs"].filter(Boolean).join("/")) && (!dir || crate)) {
        addLaunch(m, `cargo:${crate ?? "main"}`, `cargo run${manifestFlag} --`, `${m} with ${[dir, "src/main.rs"].filter(Boolean).join("/")}`);
      }
    }
    if (/\.gemspec$/.test(m)) {
      const exe = findLine(text, /\.executables\s*=\s*(?!\[\s*\])\S/);
      if (exe) addSurface("cli", "Ruby gem declares executables", { path: m, line: exe }, true);
      else addSurface("library", "Ruby gem", { path: m }, true);
    }
    if (/Package\.swift$/.test(m)) {
      if (/\.macOS\(/.test(text)) addFact(frameworks, { kind: "observed", claim: "Swift package for macOS", evidence: [{ path: m, line: findLine(text, /\.macOS\(/) }] });
      if (/\.iOS\(/.test(text)) addFact(frameworks, { kind: "observed", claim: "Swift package for iOS", evidence: [{ path: m, line: findLine(text, /\.iOS\(/) }] });
      if (/\.executableTarget\(/.test(text)) addSurface("cli", "Swift executable target", { path: m, line: findLine(text, /\.executableTarget\(/) }, true);
      if (/\.library\(/.test(text)) addSurface("library", "Swift library product", { path: m, line: findLine(text, /\.library\(/) }, true);
    }
  }

  // Source-level surface signals (bounded scan of likely entry files)
  const codeFiles = files.filter((f) => CODE_EXTS.has(extname(f)) && !isGeneratedOrMinified(f));
  const sourceFiles = codeFiles.filter((f) => !isTestFile(f));
  const swiftFiles = sourceFiles.filter((f) => f.endsWith(".swift")).slice(0, 400);
  for (const f of swiftFiles) {
    const text = readText(root, f, 256 * 1024);
    if (!text) continue;
    const mac = findLine(text, /\b(import AppKit|NSApplication|NSStatusItem|MenuBarExtra|NSWindow)\b/);
    if (mac) addSurface("desktop", "macOS app code (AppKit or menu bar)", { path: f, line: mac });
    const ios = findLine(text, /\b(import UIKit|UIApplication|UIViewController)\b/);
    if (ios) addSurface("mobile", "iOS app code (UIKit)", { path: f, line: ios });
  }
  if (files.some((f) => /\.xcodeproj\/project\.pbxproj$/.test(f))) {
    const pbx = files.find((f) => /\.xcodeproj\/project\.pbxproj$/.test(f))!;
    addFact(frameworks, { kind: "observed", claim: "Xcode project", evidence: [{ path: pbx }] });
  }
  const goMains = sourceFiles.filter((f) => f.endsWith(".go")).slice(0, 600);
  for (const f of goMains) {
    if (!/(^|\/)(main\.go|cmd\/)/.test(f)) continue;
    const text = readText(root, f, 256 * 1024);
    if (!text || !/^package main\b/m.test(text)) continue;
    const goDir = dirname(f) ? commandWord(`./${dirname(f)}`) : ".";
    if (goDir !== undefined) addLaunch(f, `go:${dirname(f) || "."}`, `go run ${goDir}`, `${f} package main`);
    if (/ListenAndServe|gin\.Default|echo\.New|fiber\.New|chi\.NewRouter/.test(text)) {
      addSurface("api", "Go main starts an HTTP server", { path: f, line: findLine(text, /ListenAndServe|gin\.Default|echo\.New|fiber\.New|chi\.NewRouter/) });
    } else {
      addSurface("cli", "Go main package", { path: f, line: 1 }, true);
    }
  }
  // A Go module whose root package is not main is a library, even when helper commands live elsewhere.
  if (fileSet.has("go.mod")) {
    for (const f of sourceFiles.filter((x) => !x.includes("/") && x.endsWith(".go")).slice(0, 50)) {
      const text = readText(root, f, 256 * 1024);
      const pkg = text ? /^package\s+(\w+)/m.exec(text) : null;
      if (!pkg) continue;
      if (pkg[1] !== "main") addSurface("library", `Go package ${pkg[1]} at the module root`, { path: f, line: lineOf(text!, pkg.index) }, true);
      break;
    }
  }
  // A JVM build with no app, server, or Android signal is a library.
  const jvmBuild = ["pom.xml", "build.gradle.kts", "build.gradle"].find((f) => fileSet.has(f));
  if (jvmBuild && !["api", "mcp", "mobile", "desktop", "web-ui"].some((k) => surfaceEvidence.has(k as SurfaceKind)) && !files.some((f) => f.endsWith("AndroidManifest.xml"))) {
    const text = readText(root, jvmBuild) ?? "";
    const main = findLine(text, /\b(mainClass|Main-Class|mainClassName)\b|^\s*id\s*\(?\s*["']application["']|^\s*application\s*$/m);
    if (main) addSurface("cli", "JVM build declares a main class", { path: jvmBuild, line: main }, true);
    else addSurface("library", "JVM build with no app or server plugin", { path: jvmBuild }, true);
  }
  if (fileSet.has("src/main.rs") && !surfaceEvidence.has("api") && !surfaceEvidence.has("desktop") && !surfaceEvidence.has("game")) {
    addSurface("cli", "Rust binary crate (src/main.rs)", { path: "src/main.rs" }, true);
  }
  if (fileSet.has("src/lib.rs")) addSurface("library", "Rust library crate", { path: "src/lib.rs" }, true);
  for (const m of extensionManifests) addSurface("extension", "browser extension manifest", m);
  // A game written without an engine dependency: modules named for the game plus a frame loop or a canvas.
  if (!surfaceEvidence.has("game")) {
    const webCode = sourceFiles.filter((f) => /\.(js|mjs|ts|jsx|tsx)$/.test(f) && !/(^|\/)(examples?|samples?|demos?|docs?|scripts?|tools?|libs?|vendor)\//.test(f));
    const named = webCode.find((f) => /(^|[\/_.-])game(play|[_-]?(manager|loop|state|engine|logic))?([\/_.-]|$)/i.test(f));
    if (named) {
      for (const f of webCode.slice(0, 1500)) {
        const text = readText(root, f, 256 * 1024);
        const line = text ? findLine(text, /\brequestAnimationFrame\s*\(|\.getContext\(\s*["'](2d|webgl2?)["']/) : undefined;
        if (line === undefined) continue;
        addSurface("game", "game modules and a frame loop, with no engine dependency", { path: named }, true);
        addSurface("game", "game modules and a frame loop, with no engine dependency", { path: f, line }, true);
        break;
      }
    }
  }
  // An Android app declares a launcher activity, whatever its Gradle plugins are called.
  if (!surfaceEvidence.has("mobile")) {
    for (const f of files.filter((x) => x.endsWith("AndroidManifest.xml") && !isTestFile(x)).slice(0, 50)) {
      const text = readText(root, f);
      const line = text ? findLine(text, /android\.intent\.category\.LAUNCHER/) : undefined;
      if (line === undefined) continue;
      addSurface("mobile", "Android app with a launcher activity", { path: f, line });
      break;
    }
  }
  // An MCP dependency names a library a client could use too. A file that imports a server module and starts a
  // server is the product's own server.
  if (surfaceEvidence.has("mcp")) {
    let found = 0;
    for (const f of sourceFiles.filter((x) => /\.(ts|mts|js|mjs|cjs|py|go|rs|cs|java|kt)$/.test(x) && !AUX.test(dirname(x))).slice(0, 2000)) {
      const text = readText(root, f, 256 * 1024);
      if (!text || !MCP_SERVER_IMPORT.test(text)) continue;
      const hit = codeLines(text).find(({ line }) => MCP_SERVER_START.test(line));
      if (!hit) continue;
      addSurface("mcp", "code starts an MCP server", { path: f, line: hit.index + 1 });
      if (++found === 3) break;
    }
  }
  const htmlEntry = ["index.html", "public/index.html", "src/index.html", "web/index.html", "static/index.html", "www/index.html"].find((f) => fileSet.has(f));
  if (htmlEntry && !surfaceEvidence.has("web-ui") && !surfaceEvidence.has("game")) {
    const html = readText(root, htmlEntry) ?? "";
    const interactive = findLine(html, /<(button|form|input|select|textarea)\b/i);
    if (interactive) addSurface("web-ui", "interactive HTML page", { path: htmlEntry, line: interactive });
    else addSurface("web-ui", "HTML entry page", { path: htmlEntry }, true);
  }
  if (!surfaceEvidence.has("api")) {
    for (const f of sourceFiles.filter((x) => /\.(ts|js|mjs|py)$/.test(x)).slice(0, 1500)) {
      if (!/(server|app|main|index|api)\.[a-z]+$/.test(f)) continue;
      const text = readText(root, f, 256 * 1024);
      if (!text) continue;
      const line = findLine(text, /\.listen\(\s*(process\.env\.\w+|\d{2,5}|port)|uvicorn\.run\(|Bun\.serve\(|Deno\.serve\(/);
      if (line) {
        addSurface("api", "code starts an HTTP server", { path: f, line }, true);
        break;
      }
    }
  }

  // Surfaces with a primary pick. Evidence near the root counts most; evidence in examples,
  // test apps, and benchmarks counts little; the package named after the repo counts extra.
  const rootBase = pathBasename(root).toLowerCase();
  const rootPkgName = (rootPkg?.name ?? "").replace(/^@[^/]+\//, "").replace(/-(monorepo|workspace|root|repo)$/, "").toLowerCase();
  // A root named @acme/root or @acme/monorepo points at the package named acme.
  const rootScope = /^@([^/]+)\/(root|monorepo|workspace|repo)$/.exec(rootPkg?.name ?? "")?.[1]?.toLowerCase();
  const mainPackageDirs = new Set<string>();
  for (const pj of packageJsons) {
    if (pj === "package.json") continue;
    const n = (readPackageJson(root, pj)?.name ?? "").replace(/^@[^/]+\//, "").toLowerCase();
    if (n && (n === rootBase || n === rootPkgName || n === rootScope)) mainPackageDirs.add(dirname(pj));
  }
  const inMain = (path: string): boolean => [...mainPackageDirs].some((d) => path.startsWith(`${d}/`));
  const isAux = (path: string): boolean => !inMain(path) && AUX.test(dirname(path));
  const scoreOf = (kind: SurfaceKind): number => {
    const seen = new Set<string>();
    const weights: number[] = [];
    for (const e of surfaceEvidence.get(kind)!.evidence) {
      if (seen.has(e.path)) continue;
      seen.add(e.path);
      const dir = dirname(e.path);
      // public/, static/, www/, and web/ at the root hold the page the root app serves, as Express's
      // express.static("public") does, so a page there is as close to the product as a root file.
      const depth = kind === "web-ui" && SERVED_DIR.test(e.path) ? 0 : dir ? dir.split("/").length : 0;
      let w = 1 / (1 + depth);
      if (e.inferred) w *= 0.3;
      if (isAux(e.path)) w *= 0.1;
      if (inMain(e.path)) w *= 3;
      weights.push(w);
    }
    // The three strongest pieces of evidence decide, so many weak signals cannot outvote one strong one.
    const score = weights.sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
    return kind === "library" ? score * 0.5 : score;
  };
  const scores = new Map([...surfaceEvidence.keys()].map((k) => [k, scoreOf(k)] as const));
  // A surface seen only in examples, test apps, or tooling ranks below any surface seen in the product itself.
  const onlyAux = new Map([...surfaceEvidence.entries()].map(([k, v]) => [k, v.evidence.every((e) => isAux(e.path))] as const));
  const kinds = [...surfaceEvidence.keys()].sort(
    (a, b) =>
      Number(onlyAux.get(a)) - Number(onlyAux.get(b)) ||
      scores.get(b)! - scores.get(a)! ||
      SURFACE_PRIORITY.indexOf(a) - SURFACE_PRIORITY.indexOf(b),
  );
  const primaryKind = kinds[0];
  const surfaces: Surface[] = kinds.map((kind) => {
    const s = surfaceEvidence.get(kind)!;
    const allAux = onlyAux.get(kind)!;
    const evidence = s.evidence.slice(0, 4).map(({ inferred: _i, ...e }) => e);
    return { kind, primary: kind === primaryKind, claim: s.claims.slice(0, 3).join("; ") + (allAux ? AUX_ONLY : ""), evidence };
  });
  if (surfaces.length === 0) unknowns.push("Could not tell what a user touches (web UI, CLI, API, MCP server, app, or library). Read the README and entry points.");
  const contenders = kinds.filter((k) => k !== primaryKind && scores.get(k)! >= scores.get(primaryKind!)! * 0.6);
  if (contenders.length) {
    unknowns.push(`The primary surface (${primaryKind}) was picked from where the evidence sits, and ${contenders.join(", ")} came close. Confirm it from the README.`);
  }

  // Commands from other build tools
  const makefile = ["Makefile", "makefile", "GNUmakefile"].find((f) => fileSet.has(f));
  if (makefile) {
    const text = readText(root, makefile) ?? "";
    const lineAt = lineFinder(text);
    // A target and its colon share a line.
    for (const m of text.matchAll(/^([A-Za-z0-9][A-Za-z0-9_.-]*)[ \t]*:(?!=)/gm)) {
      const name = m[1]!;
      if (commands.some((c) => c.name === `make:${name}`)) continue;
      commands.push({ name: `make:${name}`, command: `make ${name}`, purpose: classifyScript(name, ""), source: `${makefile}:${lineAt(m.index ?? 0)}` });
    }
  }
  const justfile = ["justfile", "Justfile", ".justfile"].find((f) => fileSet.has(f));
  if (justfile) {
    const text = readText(root, justfile) ?? "";
    const lineAt = lineFinder(text);
    // A recipe's name, parameters, and colon share a line. A pattern that crossed lines took `foo bar` on one line
    // and a colon lines later for a recipe, and backtracked over the rest of the file from every line.
    for (const m of text.matchAll(/^([A-Za-z0-9][A-Za-z0-9_-]*)([ \t]+[^:=\n]*)?:(?!=)/gm)) {
      commands.push({ name: `just:${m[1]}`, command: `just ${m[1]}`, purpose: classifyScript(m[1]!, ""), source: `${justfile}:${lineAt(m.index ?? 0)}` });
    }
  }
  if (fileSet.has("Cargo.toml")) {
    commands.push({ name: "cargo:test", command: "cargo test", purpose: "test", source: "Cargo.toml" });
    commands.push({ name: "cargo:build", command: "cargo build", purpose: "build", source: "Cargo.toml" });
  }
  if (fileSet.has("go.mod")) commands.push({ name: "go:test", command: "go test ./...", purpose: "test", source: "go.mod" });
  if (fileSet.has("Package.swift")) {
    commands.push({ name: "swift:build", command: "swift build", purpose: "build", source: "Package.swift" });
    commands.push({ name: "swift:test", command: "swift test", purpose: "test", source: "Package.swift" });
  }
  const pyManifest = manifests.find((m) => /pyproject\.toml$|setup\.py$|requirements[^/]*\.txt$/.test(m));
  if (pyManifest && testFrameworks.some((t) => t.claim === "pytest")) {
    const runner = packageManager === "uv" ? "uv run pytest" : packageManager === "poetry" ? "poetry run pytest" : "pytest";
    commands.push({ name: "pytest", command: runner, purpose: "test", source: pyManifest });
  }
  if (!commands.some((c) => c.purpose === "dev" || c.purpose === "start") && !launches.length && primaryKind && ["web-ui", "game", "api", "mcp", "desktop", "mobile"].includes(primaryKind)) {
    unknowns.push("No dev or start command found. Find how the app launches (README, Dockerfile, Procfile) before writing a verify skill.");
  }

  // Tests
  // Helpers and setup files are read for test tools (a global fake clock lives in a setup file) but are not counted.
  const testPaths = codeFiles.filter((f) => isTestFile(f) && !TEST_DATA_DIR.test(f));
  const suffixRoots = new Set(testPaths.filter((f) => JS_EXTS.includes(extname(f)) && JS_TEST_NAME.test(f)).map(testRoot).filter((r): r is string => r !== undefined));
  const testFiles = testPaths.filter((f) => countsAsTest(f, suffixRoots));
  const sampleTestFiles = testFiles.slice(0, 8);
  // Tests that already pin time, or already compare screenshots, are the determinism and scenario lanes in part.
  const FAKE_CLOCK = /\buseFakeTimers\b|\bsetSystemTime\(|start_paused\s*=\s*true|\btime::pause\(|\bfreezegun\b|\bfreeze_time\b|\btime_machine\b|\bNewSimulatedClock\b|\bNewFakeClock\b|\bclock\.NewMock\(|\bFakeClock\b|\bTestClock\b|\btravel_to\b|\bTimecop\b/;
  const VISUAL_BASELINE = /\bmatchesGoldenFile\(|\bcaptureRoboImage\(|\bpaparazzi\.snapshot\(|\btoHaveScreenshot\(|\btoMatchImageSnapshot\(|\b(assert|verify)Snapshot\(\s*of:/;
  let fakeClock: Evidence | undefined;
  let visualBaseline: Evidence | undefined;
  for (const f of testPaths.slice(0, 800)) {
    const text = readText(root, f, 256 * 1024);
    if (!text) continue;
    const ext = extname(f);
    let masked: ReturnType<typeof codeOnly> | undefined;
    const code = (): ReturnType<typeof codeOnly> => (masked ??= codeOnly(text, ext));
    // Each pattern runs on the raw text first, so only files that name a tool pay for blanking strings.
    const inCode = (re: RegExp): number | undefined => (re.test(text) ? findLine(code().code, re) : undefined);
    if (!fakeClock) {
      const line = inCode(FAKE_CLOCK);
      if (line) fakeClock = { path: f, line };
    }
    if (!visualBaseline) {
      const line = inCode(VISUAL_BASELINE);
      if (line) visualBaseline = { path: f, line };
    }
    let goImports: Set<number> | undefined;
    let lineAt: ((index: number) => number) | undefined;
    for (const t of TEST_IMPORTS) {
      if (!t.exts.includes(ext)) continue;
      for (const m of text.matchAll(t.pattern)) {
        const line = (lineAt ??= lineFinder(text))(m.index);
        if (!code().startsInCode[line - 1]) continue;
        if (ext === ".go" && !(goImports ??= goImportLines(text)).has(line)) continue;
        addFact(testFrameworks, { kind: "observed", claim: t.label, evidence: [{ path: f, line }] });
        break;
      }
    }
    for (const t of TEST_CALLS) {
      const line = t.exts.includes(ext) ? inCode(t.pattern) : undefined;
      if (line) addFact(testFrameworks, { kind: "observed", claim: t.label, evidence: [{ path: f, line }] });
    }
  }
  if (testFiles.some((f) => f.endsWith("_test.go"))) {
    addFact(testFrameworks, { kind: "observed", claim: "go test", evidence: [{ path: testFiles.find((f) => f.endsWith("_test.go"))! }] });
  }
  if (testFiles.length === 0) unknowns.push("No test files found.");

  // Existing verification
  // verify-anything is this tool's own skill, not a verify skill for the app.
  const verifySkills = files.filter((f) => /^\.(agents|cursor|claude|codex|gemini)\/skills\/verify-[^/]+\/SKILL\.md$/.test(f) && !/\/verify-anything\//.test(f));
  // .verify is left out of the file list, so the registry is looked for by name.
  const registry = exists(root, ".verify/checks.json") ? ".verify/checks.json" : undefined;
  // As drift reads them: a verify-<area>-formal skill, or one a registered check outside the e2e lane names,
  // is that lane's skill, not the e2e verify skill that launches and drives the app. Folders are compared by
  // real path, so a check that names the skill through a .claude/skills link still matches it.
  const real = (rel: string): string | undefined => {
    try {
      return realpathSync(join(root, rel));
    } catch {
      return undefined;
    }
  };
  const laneSkills = new Map<string, string>();
  const registered = registry ? readJson<{ checks?: unknown }>(root, registry)?.checks : undefined;
  for (const c of Array.isArray(registered) ? (registered as { lane?: unknown; skill?: unknown }[]) : []) {
    if (typeof c?.skill !== "string" || typeof c.lane !== "string" || c.lane === "e2e") continue;
    const dir = real(c.skill.replace(/\\/g, "/").replace(/\/SKILL\.md$/, ""));
    if (dir) laneSkills.set(dir, c.lane);
  }
  for (const s of verifySkills) {
    const at = real(dirname(s));
    const byCheck = at ? laneSkills.get(at) : undefined;
    const lane = basename(dirname(s)).endsWith("-formal") ? "formal" : byCheck;
    if (lane) {
      verification.push({ kind: "observed", claim: `${lane} verification skill ${dirname(s)}`, evidence: [{ path: s }, ...(byCheck && registry ? [{ path: registry }] : [])] });
      continue;
    }
    const featureMap = files.filter((f) => f.startsWith(`${dirname(s)}/features/`) && f.endsWith(".md"));
    verification.push({
      kind: "observed",
      claim: `verification skill ${dirname(s)}${featureMap.length ? ` with ${featureMap.length} feature map files` : " (no feature map)"}`,
      evidence: [{ path: s }],
    });
  }
  const otherSkills = files.filter((f) => /^\.(agents|cursor|claude|codex|gemini)\/skills\/[^/]+\/SKILL\.md$/.test(f) && !verifySkills.includes(f) && !/\/verify-anything\//.test(f));
  for (const s of otherSkills) {
    const text = readText(root, s, 64 * 1024) ?? "";
    if (FORMAL_SKILL.test(text)) {
      verification.push({ kind: "observed", claim: `formal verification skill ${dirname(s)}`, evidence: [{ path: s }] });
    }
  }
  const configChecks: [RegExp, string][] = [
    [/(^|\/)playwright\.config\.[a-z]+$/, "Playwright config"],
    [/(^|\/)e2e\.config\.[a-z]+$/, "e2e (TesterArmy) config"],
    [/(^|\/)cypress\.config\.[a-z]+$/, "Cypress config"],
    [/(^|\/)\.maestro\/|(^|\/)maestro\/.*\.ya?ml$/, "Maestro flows"],
    [/(^|\/)stryker\.conf/, "Stryker mutation testing"],
    [/(^|\/)(?:\.cargo\/)?mutants\.toml$/, "cargo-mutants mutation testing"],
  ];
  for (const [re, label] of configChecks) {
    const hit = files.find((f) => re.test(f));
    if (hit) verification.push({ kind: "observed", claim: label, evidence: [{ path: hit }] });
  }
  if (registry) verification.push({ kind: "observed", claim: "Verify Anything check registry", evidence: [{ path: registry }] });
  if (files.includes("verify.sh")) verification.push({ kind: "observed", claim: GATE_SCRIPT, evidence: [{ path: "verify.sh" }] });
  const formalFiles: [RegExp, string][] = [
    [/\.tla$/, "TLA+ specs"],
    [/\.qnt$/, "Quint specs"],
    [/(^|\/)lakefile\.(lean|toml)$|\.lean$/, "Lean"],
    [/\.dfy$/, "Dafny"],
    [/\.als$/, "Alloy"],
    [/\.thy$/, "Isabelle"],
  ];
  for (const [re, label] of formalFiles) {
    const hits = files.filter((f) => re.test(f) && (label !== "Alloy" || alloyFiles.has(f)));
    if (hits.length) verification.push({ kind: "observed", claim: `${label} (${hits.length} files)`, evidence: hits.slice(0, 3).map((path) => ({ path })) });
  }
  const rustFiles = codeFiles.filter((f) => f.endsWith(".rs")).slice(0, 800);
  let foundKani = false;
  let foundVerus = false;
  for (const f of rustFiles) {
    const text = readText(root, f, 256 * 1024);
    if (!text) continue;
    const maybeKani = !foundKani && text.includes("kani::proof");
    const maybeVerus = !foundVerus && text.includes("verus!");
    if (!maybeKani && !maybeVerus) continue;
    // Strip comments and string literals (including raw strings) so mentions inside comments or strings never count.
    const stripped = codeOnly(text, ".rs").code;
    if (maybeKani) {
      const line = findLine(stripped, /#\[kani::proof\]/);
      if (line) {
        verification.push({ kind: "observed", claim: "Kani proof harnesses", evidence: [{ path: f, line }] });
        foundKani = true;
      }
    }
    if (maybeVerus) {
      const line = findLine(stripped, /\bverus!\s*\{/);
      if (line) {
        verification.push({ kind: "observed", claim: "Verus formal proofs", evidence: [{ path: f, line }] });
        foundVerus = true;
      }
    }
    if (foundKani && foundVerus) break;
  }
  if (files.some((f) => /^fuzz\/fuzz_targets\//.test(f))) verification.push({ kind: "observed", claim: "cargo-fuzz targets", evidence: [{ path: "fuzz/" }] });
  if (fakeClock) verification.push({ kind: "observed", claim: "tests control the clock (fake timers or a paused clock)", evidence: [fakeClock] });
  if (visualBaseline) verification.push({ kind: "observed", claim: "screenshot baselines in tests", evidence: [visualBaseline] });
  // Golden files are expected output, but golden screenshots are the scenario lane, not determinism.
  const screenshotDir = visualBaseline ? dirname(visualBaseline.path) : undefined;
  const determinismTest = testPaths.find((f) => namesReplayTest(f) || (/golden/i.test(f) && !(screenshotDir !== undefined && f.startsWith(`${screenshotDir}/`))));
  if (determinismTest) verification.push({ kind: "inferred", claim: "determinism or replay tests (by file name)", evidence: [{ path: determinismTest }] });
  // A template that is only headings records nothing yet.
  const releaseDoc = files.find((f) => /release[-_]?(validation|checklist|qa)\.md$/i.test(f) && (readText(root, f) ?? "").split("\n").some((l) => l.trim() !== "" && !/^\s*#/.test(l)));
  if (releaseDoc) verification.push({ kind: "observed", claim: "release validation doc", evidence: [{ path: releaseDoc }] });

  // Agent rules
  const ruleFiles = files.filter((f) =>
    /^(AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.cursorrules|\.github\/copilot-instructions\.md|\.cursor\/rules\/[^/]+\.mdc?|\.windsurfrules)$/.test(f),
  );
  const agentRules = ruleFiles.map((path) => {
    const text = readText(root, path, 256 * 1024) ?? "";
    return { path, mentionsVerification: /\b(verif\w*|evidence|screenshot|proof|e2e|end.to.end)\b/i.test(text) };
  });

  // CI
  const ci: Survey["ci"] = [];
  for (const wf of files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).slice(0, 20)) {
    const text = readText(root, wf) ?? "";
    const runs: string[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)-?\s*run:\s*(.*)$/.exec(lines[i]!);
      if (!m) continue;
      const inline = m[2]!.trim();
      if (inline && !/^[|>][-+]?$/.test(inline)) {
        runs.push(inline.slice(0, 160));
        continue;
      }
      const indent = m[1]!.length;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() === "") continue;
        if (l.length - l.trimStart().length <= indent) break;
        runs.push(l.trim().slice(0, 160));
        if (runs.length > 40) break;
      }
    }
    ci.push({ path: wf, runs: [...new Set(runs)].slice(0, 25) });
  }
  for (const other of [".gitlab-ci.yml", ".circleci/config.yml", "azure-pipelines.yml", "Jenkinsfile", ".buildkite/pipeline.yml"]) {
    if (fileSet.has(other)) ci.push({ path: other, runs: [] });
  }

  // Hotspots
  const isGame = surfaceEvidence.has("game");
  // Test support (test brokers, drivers, helpers) and tooling hold no product orderings.
  const TEST_SUPPORT = /(^|\/)(test[\w-]*|[\w-]*[-_]tests?|testing|mocks?|__mocks__|fakes?)\/|(^|\/)(tests?|testing|testutils?|conftest)\.[a-z]+$/i;
  const scanFiles = sourceFiles
    .filter((f) => !/\.(vue|svelte|astro)$/.test(f) && !/(^|\/)(scripts?|examples?|docs?|fixtures?|tools?)\//.test(f) && !TEST_SUPPORT.test(f))
    .slice(0, 4000);
  const formal: Hotspot[] = [];
  // Code that cites a published spec has a right answer outside the repo: the reference lane's job.
  const SPEC_CITATION = /\bRFC[ -]?\d{3,5}\b|\bISO[ -]?(8601|4217|639|3166|20022)\b|\bIEEE[ -]?754\b|\bECMA-?\d{3}\b|\bUnicode (Technical Standard|Technical Report|UAX)\b/;
  const specCitations: Evidence[] = [];
  const nondet: Hotspot[] = [];
  const pure: Hotspot[] = [];
  const ndSignals = NONDETERMINISM_SIGNALS.filter((s) => isGame || !s.gameOnly);
  for (const f of scanFiles) {
    const text = readText(root, f, 300 * 1024);
    if (!text) continue;
    if (specCitations.length < 5 && !AUX.test(dirname(f))) {
      const m = SPEC_CITATION.exec(text);
      if (m) specCitations.push({ path: f, line: lineOf(text, m.index), note: m[0] });
    }
    const fr = scanSignals(text, FORMAL_SIGNALS, extname(f));
    const strongSingle = fr.distinct === 1 && fr.score >= 12;
    if ((fr.score >= 8 && fr.distinct >= 2) || strongSingle) formal.push({ path: f, score: fr.score, signals: fr.hits.slice(0, 6) });
    const nr = scanSignals(text, ndSignals, extname(f));
    if (nr.score >= 3) nondet.push({ path: f, score: nr.score, signals: nr.hits.slice(0, 4) });
    const name = basename(f).toLowerCase();
    if (!/\.(tsx|jsx)$/.test(f)) {
      // Whole words only: update.ts is not date logic and syntax.ts is not tax logic.
      const fileTokens = PURE_NAME_TOKENS.filter((t) => hasWordStarting(basename(f), [t]) || dirname(f).toLowerCase().split("/").some((d) => d.startsWith(t)));
      const exportRe = /^\s*(export\s+(async\s+)?function\s+(\w+)|export\s+const\s+(\w+)\s*=\s*(\([^)]*\)|\w+)\s*=>|def\s+([a-z]\w*)\s*\(|pub\s+fn\s+(\w+)|func\s+([A-Z]\w*)\s*\(|(public\s+)?(static\s+)?func\s+(\w+)\s*\()/;
      const signals: Signal[] = [];
      let namedHits = 0;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length && signals.length < 8; i++) {
        const m = exportRe.exec(lines[i]!);
        if (!m || REQUEST_HANDLER.test(lines[i]!)) continue;
        const fn = m.slice(3).find((g) => g && /^\w+$/.test(g) && !/^(public|static|async)$/.test(g)) ?? "function";
        if (hasWordStarting(fn, PURE_NAME_TOKENS)) namedHits++;
        signals.push({ signal: `function ${fn}`, line: i + 1, text: lines[i]!.trim().slice(0, 140) });
      }
      // CommonJS (module.exports = { tax }, exports.tax = ...) and ES export lists (export { tax }) name
      // functions declared elsewhere in the file. Such a list in an app is often a bag of controllers or
      // validators, so a file seen only through one counts when a function's name says what it computes.
      const direct = signals.length;
      if (/\.[cm]?[jt]s$/.test(f)) {
        for (const { fn, line } of listedExports(text, lines)) {
          if (REQUEST_HANDLER.test(lines[line]!)) continue;
          if (signals.length >= 8) break;
          if (signals.some((x) => x.signal === `function ${fn}`)) continue;
          if (hasWordStarting(fn, PURE_NAME_TOKENS)) namedHits++;
          signals.push({ signal: `function ${fn}`, line: line + 1, text: lines[line]!.trim().slice(0, 140) });
        }
      }
      if (signals.length && (namedHits || (direct && fileTokens.length))) {
        pure.push({ path: f, score: fileTokens.length * 3 + namedHits * 2 + Math.min(signals.length, 6), signals: signals.slice(0, 6) });
      }
    }
  }
  if (specCitations.length) {
    const cited = [...new Set(specCitations.map((e) => e.note))].slice(0, 3).join(", ");
    frameworks.push({ kind: "observed", claim: `cites published specs (${cited})`, evidence: specCitations.slice(0, 3) });
  }
  const top = (list: Hotspot[]): Hotspot[] => list.sort((a, b) => b.score - a.score || byCodeUnits(a.path, b.path)).slice(0, 8);

  const name =
    rootPkg?.name ??
    (() => {
      const cargo = readText(root, "Cargo.toml");
      const m = cargo && /^\s*name\s*=\s*"([^"]+)"/m.exec(cargo);
      if (m) return m[1];
      const py = readText(root, "pyproject.toml");
      const p = py && /^\s*name\s*=\s*"([^"]+)"/m.exec(py);
      if (p) return p[1];
      return undefined;
    })() ??
    pathBasename(root);

  return {
    root,
    name,
    git,
    files: { total: files.length, truncated: listing.truncated },
    languages: languages.slice(0, 8),
    packageManager,
    manifests: manifests.slice(0, 30),
    frameworks,
    surfaces,
    commands: [...launches.sort((a, b) => a.depth - b.depth).slice(0, 5).map(({ depth: _d, ...c }) => c), ...commands].slice(0, 60),
    testing: { frameworks: testFrameworks, testFiles: testFiles.length, sampleTestFiles },
    codeGlobs: codeGlobsOf(files, (f) => manifestPattern.test(f)),
    verification,
    agentRules,
    ci,
    hotspots: { formal: top(formal), nondeterminism: top(nondet), pure: top(pure) },
    unknowns,
  };
}
