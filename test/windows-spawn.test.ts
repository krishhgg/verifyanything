// On Windows, npm, npx, claude, and codex are .cmd scripts. Node starts only .exe and .com files by
// name, so a call that passes one of those names with an argument list fails there with ENOENT, as the
// first Windows CI run did for `npm run build`. Code and tests start them through launch or execProgram
// from src/core/exec.ts, directly or through a helper in the same file that calls one of them. This scan
// finds calls that pass the bare name instead. It reads call sites only: a name that reaches spawn
// through a variable is not caught here.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const CLIS = ["npm", "npx", "pnpm", "yarn", "claude", "codex", "cursor-agent"];
const ALLOWED = new Set(["launch", "execProgram"]);
const CALL = new RegExp(String.raw`([\w$]+)\(\s*["'\`](${CLIS.join("|")})["'\`]\s*,\s*\[`, "g");

/** Whether `text` defines `fn` as a function whose body starts programs through launch or execProgram. */
function wrapsLaunch(text: string, fn: string): boolean {
  const start = text.search(new RegExp(String.raw`^\s*(?:export\s+)?function\s+${fn}\(`, "m"));
  if (start === -1) return false;
  const end = text.indexOf("\n}\n", start);
  return /\b(launch|execProgram)\(/.test(text.slice(start, end === -1 ? undefined : end));
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "fixtures" ? [] : sources(p);
    return /\.(ts|mts|js|mjs|cjs)$/.test(e.name) ? [p] : [];
  });
}

describe("programs npm installs as .cmd scripts on Windows", () => {
  it("are never started by bare name with an argument list", () => {
    const found: string[] = [];
    for (const file of ["src", "test", "bench", "scripts"].flatMap((d) => sources(join(ROOT, d)))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(CALL)) {
        if (ALLOWED.has(m[1]!) || wrapsLaunch(text, m[1]!)) continue;
        const line = text.slice(0, m.index).split("\n").length;
        found.push(`${relative(ROOT, file)}:${line} ${m[1]}("${m[2]}", [...])`);
      }
    }
    expect(found, "start these with launch() or execProgram() from src/core/exec.ts").toEqual([]);
  });
});
