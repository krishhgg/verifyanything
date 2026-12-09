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
