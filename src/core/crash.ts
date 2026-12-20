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
  // TLA+ SANY parser / TLC config / `va formal` tool errors (syntax & setup errors must not count as fail-first proofs).
  /^Parsing or semantic analysis failed\.$/,
  /^Semantic errors:$/,
  /^Lexical error at line \d+.*/,
  /^Encountered ".*" at line \d+, column \d+.*/,
  /^\*\*\*Parse Error\*\*\*$/,
  /^Fatal errors while parsing TLA\+ spec\b.*/,
  /^Error: Parsing or semantic analysis failed\b.*/,
  /^Error: Cannot find source file for module \b.*/,
  /^Error: The configuration file .* (?:could not be found|has syntax errors)\b.*/,
  /^Error: TLC threw an unexpected exception\b.*/,
  /^FAIL\s+.+\.cfg: expected .*, got error\b.*/,
  /"toolError"\s*:\s*true\b/,
  /^Unexpected exit code \d+ for .*/,
  /^Timed out after \d+s\.$/,
  /^Could not start (?:java|docker): .*/,
  /^Process killed by SIG\w+\.$/,
  /^(?:error\s+|"error":\s*")?TLC needs Java 11\+(?: or Docker\.|, found ).*/,
  /^(?:error\s+|"error":\s*")?Java 11\+ not found on PATH\..*/,
  /^(?:error\s+|"error":\s*")?Docker is not available .*/,
  /^(?:error\s+|"error":\s*")?Docker image .+ is not present locally.*/,
  /^(?:error\s+|"error":\s*")?Failed to pull Docker image .+:.*/,
  /^(?:error\s+|"error":\s*")?tla2tools\.jar (?:from environment does not exist:|v\S+ .+ not found and --no-download is set\.|SHA-256 mismatch:).*/,
  /^(?:error\s+|"error":\s*")?Failed to download tla2tools\.jar\b.*/,
  /^(?:error\s+|"error":\s*")?Invalid TLC expect directive\b.*/,
  /^(?:error\s+|"error":\s*")?Invalid TLC config name\b.*/,
  /^(?:error\s+|"error":\s*")?Invalid TLA\+ module name\b.*/,
  /^(?:error\s+|"error":\s*")?Config .+ expects \S+\.tla in\b.*/,
  /^(?:error\s+|"error":\s*")?Spec path (?:does not exist:|.+ (?:is outside the repository|is a symbolic link)).*/,
  /^(?:error\s+|"error":\s*")?.+ is not a (?:\.cfg file or directory|regular file or directory)\..*/,
  /^(?:error\s+|"error":\s*")?No \.cfg files found in\b.*/,
  /^(?:error\s+|"error":\s*")?No spec directory or \.cfg files given\b.*/,
  /^(?:error\s+|"error":\s*")?Could not read .+\.cfg:.*/,
  /^(?:error\s+|"error":\s*")?(?:runner must be auto, java, or docker|workers must be \\?"auto\\?" or a whole number).*/,
];

/**
 * The first line of the broken output that shows a load or compile crash and is not in the unbroken
 * output too. A check whose passing output already prints such a line is not judged by it.
 */
export function loadCrash(cleanOutput: string, brokenOutput: string): string | undefined {
  const seen = new Set(cleanOutput.replace(COLOR, "").split("\n").map((l) => l.trim()));
  for (const raw of brokenOutput.replace(COLOR, "").split("\n")) {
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
  /^=*[^\n=]*\b[1-9]\d* (?:passed|failed|errors?|xfailed|xpassed)\b.* in [\d.]+s\s*=*$/,
  /^(?:ok|FAIL)\s+\S+\s+(?:[\d.]+s|\(cached\))(?:\s+coverage: [^[]*)?$/,
  /^--- (?:PASS|FAIL)\b/,
  /^running [1-9]\d* tests?$/,
  /^[1-9]\d* (?:passing|failing)\b/,
  // Node counts skipped and todo tests in "tests". Only outcomes establish execution.
  /^(?:#|ℹ) (?:pass|fail) [1-9]\d*$/,
];

const COLOR = /\x1b\[[0-9;]*m/g;

/**
 * The line of a run's output that shows its test runner ran no tests, when no other line shows that one ran.
 * Such a run passes or fails whatever the code does, so it shows nothing about a break.
 */
export function testCountProblem(output: string): { empty: string } | { uncertain: true } | undefined {
  const lines = output.replace(COLOR, "").split("\n").map((l) => {
    const text = l.trim();
    if (text.length <= 1024) return text;
    if (/^[.s]+$/.test(text)) return text.includes(".") ? "." : "s";
    // A pytest summary can sit between very wide separators. Trim those in linear
    // time and never feed a whole log or binary dump to the summary expressions.
    let start = 0;
    let end = text.length;
    while (text[start] === "=") start++;
    while (end > start && text[end - 1] === "=") end--;
    return end - start > 1024 ? "" : text.slice(start, end).trim();
  });
  if (lines.some((l) => RAN_SOME.some((re) => re.test(l)))) return undefined;
  // Python unittest and Django include skipped tests in the count. The next nonempty
  // line carries the skip count. Only a suite that ran something overrides an empty one.
  let python: string | undefined;
  let uncertain = false;
  if (output.includes("Ran ")) {
    let start = 0;
    for (const [i, text] of lines.entries()) {
      const summary = /^Ran (\d+) tests? in [\d.]+s$/.exec(text);
      if (!summary) continue;
      let next = i + 1;
      while (lines[next] === "") next++;
      const skipped = /^OK \(skipped=(\d+)\b/.exec(lines[next] ?? "");
      const count = Number(summary[1]);
      if (count > Number(skipped?.[1] ?? 0)) return undefined;
      if (!count) python ??= text;
      else {
        // Skipped classes and subtests add to the skip count independently of testsRun.
        // A dot or a verbose success proves something ran. Quiet summaries alone cannot.
        let sawSkip = false;
        let verboseTest = false;
        for (let j = start; j < i; j++) {
          const line = lines[j]!;
          if ((/^[.s]+$/.test(line) && line.includes(".")) || / \.\.\. ok$/.test(line)) return undefined;
          // A test writing to stderr can put its result on a new line.
          if (line.includes(" ... ")) verboseTest = !line.includes(" ... skipped ");
          if (verboseTest && line === "ok") return undefined;
          if (/^s+$/.test(line) || / \.\.\. skipped /.test(line)) sawSkip = true;
        }
        if (sawSkip) python ??= `${text} (all skipped)`;
        else uncertain = true;
      }
      start = i + 1;
    }
  }
  const nodeSkipped = lines.some((l) => /^(?:#|ℹ) pass 0$/.test(l)) && lines.some((l) => /^(?:#|ℹ) fail 0$/.test(l))
    ? lines.find((l) => /^(?:#|ℹ) (?:skipped|todo) [1-9]\d*$/.test(l))
    : undefined;
  const line = python ?? nodeSkipped ?? lines.find((l) => RAN_NONE.some((re) => re.test(l)));
  if (line !== undefined) return { empty: line.length > 200 ? line.slice(0, 197) + "..." : line };
  return uncertain ? { uncertain: true } : undefined;
}

export function ranNoTests(output: string): string | undefined {
  const problem = testCountProblem(output);
  return problem && "empty" in problem ? problem.empty : undefined;
}
