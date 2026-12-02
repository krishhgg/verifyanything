/**
 * Lines that show the code never loaded or compiled, or the check's command never ran its tests, so the
 * check failed before its assertions ran. Node and Python errors, TypeScript, esbuild (vitest), Rust, Go,
 * a missing npm, pnpm, or yarn script, a test runner that found no tests, and a shell command not found.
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
