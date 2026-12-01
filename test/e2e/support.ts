import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers.js";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const CLI = join(ROOT, "dist", "cli.js");
export const VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

/** True when `bin` is on PATH. */
export function has(bin: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
}

/** Runs the built CLI with plain output. */
export function va(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd ?? ROOT,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", ...opts.env },
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** The configs a person already has before setup runs. Setup must keep every byte that is not its own. */
export const EXISTING_CONFIGS: Record<string, string> = {
  ".claude.json": JSON.stringify({ numStartups: 4, mcpServers: { other: { type: "stdio", command: "other-server", args: [], env: {} } } }, null, 2) + "\n",
  ".codex/config.toml": 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-server"\nargs = []\n',
  ".cursor/mcp.json": JSON.stringify({ mcpServers: { other: { command: "other-server", args: [] } } }, null, 2) + "\n",
};

/** A stand-in home with existing Claude Code, Codex, and Cursor configs. Never the real home. */
export function standInHome(files: Record<string, string> = EXISTING_CONFIGS): string {
  const home = tempDir("va-e2e-home-");
  mkdirSync(join(home, ".claude"), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    writeFileSync(join(home, rel), text);
  }
  return home;
}

/** Every file under `dir` mapped to its sha256, keyed by relative path. */
export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out[relative(dir, abs)] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

/** Where tests keep recordings and transcripts. CI sets VA_E2E_EVIDENCE and uploads the folder. */
export function evidenceDir(): string {
  const dir = process.env.VA_E2E_EVIDENCE ?? tempDir("va-e2e-evidence-");
  mkdirSync(dir, { recursive: true });
  return dir;
}
