/**
 * Lines that show the code never loaded or compiled, or the check's command never ran its tests, so the
 * check failed before its assertions ran. Node and Python errors, TypeScript, esbuild (vitest), Rust, Go,
 * C and C++ compilers, linkers, javac, Maven, the C# compiler, a missing npm, pnpm, or yarn script, a test
 * runner that found no tests, and a shell command not found. Not make's own "*** [...] Error" line, which
 * also follows a test that ran and failed.
 */
const CRASH_PATTERNS = [
  /\b(?:SyntaxError|ReferenceError|ImportError|ModuleNotFoundError|IndentationError|TabError): .*/,
  /\bCannot find module\b.*/,
  /\bERR_MODULE_NOT_FOUND\b.*/,
  /\berror TS\d+: .*/,
  /\bTransform failed with \d+ errors?.*/,
  /^error\[E\d+\]: .*/,
  /^error: could not compile\b.*/,
  /^\S+\.go:\d+:\d+: .*/,
  // C, C++, Objective-C, CUDA, and Swift compilers (gcc, clang, swiftc): file:line:column: error.
  /^\S+\.(?:c|h|cc|cpp|cxx|c\+\+|hh|hpp|hxx|ipp|inl|m|mm|cu|swift):\d+:\d+: (?:fatal )?error: .*/,
  // MSVC: error C2143 compiling, error LNK2019 linking.
  /\berror (?:C|LNK)\d{4}: .*/,
  // Linkers: GNU ld, lld, and Apple ld.
  /\bundefined reference to\b.*/,
  /\bcollect2: error: ld returned\b.*/,
  /\berror: undefined symbol: .*/,
  /^Undefined symbols for architecture\b.*/,
  /^ld: symbol\(s\) not found\b.*/,
  // javac, Maven, and the C# compiler.
  /^\S+\.java:\d+: error: .*/,
  /\bCOMPILATION ERROR\b.*/,
  /\berror CS\d{4}: .*/,
  /\[build failed\].*/,
  /\bMissing script:? .*/,
  /\berror Command ".*" not found\b.*/,
  /\bNo test files found\b.*/,
  /\bNo tests found, exiting with code\b.*/,
  /\bERROR: file or directory not found: .*/,
  /^(?:\/bin\/)?(?:sh|bash|zsh|dash)(?:: line \d+|: \d+)?: .+: (?:command )?not found$/,
];

/**
 * The first line of the broken output that shows a load or compile crash and is not in the unbroken
 * output too. A check whose passing output already prints such a line is not judged by it.
 */
export function loadCrash(cleanOutput: string, brokenOutput: string): string | undefined {
  const seen = new Set(cleanOutput.split("\n").map((l) => l.trim()));
  for (const raw of brokenOutput.split("\n")) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    for (const re of CRASH_PATTERNS) {
      const m = re.exec(line);
      if (m) return line.length > 200 ? line.slice(0, 197) + "..." : line;
    }
  }
  return undefined;
}

/**
 * Summary lines that show a test runner ran no tests: a name filter or a path that matched nothing, or every
 * test skipped. Most runners then exit 0, so the run passes whatever the code does; pytest exits 5.
 */
const RAN_NONE = [
  // vitest, every test skipped, as with a -t filter that matches nothing.
  /^Tests\s+\d+ (?:skipped|todo)(?: \| \d+ (?:skipped|todo))*\s+\(\d+\)$/,
  // jest
  /^Tests:\s+(?:\d+ (?:skipped|todo), )*\d+ total$/,
  // vitest and jest with --passWithNoTests
  /\bNo test files found, exiting with code 0\b.*/,
  /\bNo tests found, exiting with code 0\b.*/,
  // pytest
  /^=*\s*no tests ran in [\d.]+s\s*=*$/,
  /^=*\s*\d+ (?:deselected|skipped)(?:, \d+ (?:deselected|skipped|warnings?))* in [\d.]+s\s*=*$/,
  // go test
  /\s\[no test files\]$/,
  /\s\[no tests to run\]$/,
  // cargo test, mocha, and node --test
  /^running 0 tests$/,
  /^0 passing\b.*/,
  /^(?:#|ℹ) tests 0$/,
];

/** Summary lines that show a runner ran at least one test, so a RAN_NONE line from another part of the command does not decide. */
const RAN_SOME = [
  /^Tests:?\s+.*\b[1-9]\d* (?:passed|failed)\b/,
  /^=*\s*.*\b[1-9]\d* (?:passed|failed|errors?|xfailed|xpassed)\b.* in [\d.]+s\s*=*$/,
  /^(?:ok|FAIL)\s+\S+\s+(?:[\d.]+s|\(cached\))(?:\s+coverage: [^[]*)?$/,
  /^--- (?:PASS|FAIL)\b/,
  /^running [1-9]\d* tests?$/,
  /^[1-9]\d* (?:passing|failing)\b/,
  /^(?:#|ℹ) tests [1-9]\d*$/,
];

const COLOR = /\x1b\[[0-9;]*m/g;

/**
 * The line of a run's output that shows its test runner ran no tests, when no other line shows that one ran.
 * Such a run passes or fails whatever the code does, so it shows nothing about a break.
 */
export function ranNoTests(output: string): string | undefined {
  const lines = output.replace(COLOR, "").split("\n").map((l) => l.trim());
  if (lines.some((l) => RAN_SOME.some((re) => re.test(l)))) return undefined;
  const line = lines.find((l) => RAN_NONE.some((re) => re.test(l)));
  return line === undefined ? undefined : line.length > 200 ? line.slice(0, 197) + "..." : line;
}
