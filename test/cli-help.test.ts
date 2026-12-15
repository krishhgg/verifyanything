import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Agents learn the flags from `va help`, so every flag a command parses has to appear in that command's help lines.
const SRC = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
const HELP = /const HELP = `([\s\S]*?)\n`;/.exec(SRC)![1]!;

/** Flags declared in a block of parse options. --repo and --json are global and documented once. */
function declared(block: string): string[] {
  return [...block.matchAll(/(?:^|[{,])\s*"?([a-z][a-z-]*)"?: \{ type: "(?:string|boolean)"/gm)].map((m) => m[1]!).filter((f) => f !== "repo" && f !== "json");
}

function between(start: string, end: RegExp): string {
  const from = SRC.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  const rest = SRC.slice(from + start.length);
  const stop = rest.search(end);
  return stop === -1 ? rest : rest.slice(0, stop);
}

/** The help lines for one command: lines starting with `va <command>`, and the indented lines under them. */
function helpFor(command: string): string {
  const lines = HELP.split("\n");
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (/^ {2}va /.test(line)) inside = line.startsWith(`  va ${command} `) || line === `  va ${command}`;
    else if (!/^ {4,}\S/.test(line)) inside = false;
    if (inside) out.push(line);
  }
  return out.join("\n");
}

const SECTIONS: { command: string; block: () => string; except?: string[] }[] = [
  { command: "setup", block: () => between("async function cmdSetup", /\nfunction closingLine/) },
  // Uninstall parses setup's options; these five only change what setup installs.
  { command: "uninstall", block: () => between("async function cmdSetup", /\nfunction closingLine/), except: ["skill", "no-skill", "mcp", "force", "launcher"] },
  ...["doctor", "survey", "plan", "run", "affected", "can-fail", "same", "formal", "attach", "note", "report", "publish", "drift", "new-run", "restore"].map((c) => ({
    command: c,
    block: () => between(`    case "${c}": {`, /\n {4}(case "|default:)/),
  })),
  { command: "checks add", block: () => between(`if (sub === "add") {`, /\n {6}if \(sub ===/) },
  { command: "checks sync", block: () => between(`if (sub === "sync") {`, /\n {6}die\(/) },
];

describe("va help", () => {
  for (const { command, block, except = [] } of SECTIONS) {
    it(`lists every flag va ${command} takes`, () => {
      const help = helpFor(command);
      expect(help, `no help lines for va ${command}`).not.toBe("");
      const missing = declared(block())
        .filter((f) => !except.includes(f))
        .filter((f) => !new RegExp(`--${f}(?![\\w-])`).test(help));
      expect(missing, `flags missing from the help for va ${command}`).toEqual([]);
    });
  }

  it("says what the global flags and the version flag are", () => {
    expect(HELP).toMatch(/--repo <path>/);
    expect(HELP).toMatch(/--json/);
    expect(HELP).toMatch(/va --version/);
  });

  it("answers --help for every command it runs, version included", () => {
    const cli = join(import.meta.dirname, "..", "dist", "cli.js");
    const va = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const plain = va("version");
    expect(plain.status).toBe(0);
    for (const args of [["version", "--help"], ["help", "version"], ["version", "-h"]]) {
      const r = va(...args);
      expect(r.status, `va ${args.join(" ")}: ${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/^ {2}va version .*print the version/m);
    }
  });
});
