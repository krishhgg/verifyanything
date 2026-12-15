#!/usr/bin/env node
// Answers "is this checkout worth driving?" without changing anything.
// Checks Node, git, that dist/ is built from the current src/, that the built CLI reports the package version,
// and which optional drivers (tmux, asciinema, claude, codex, cursor-agent) are on PATH.
//
// Usage: node .agents/skills/verify-verifyanything/scripts/doctor.mjs [--json]
// Exit 0 when healthy. Exit 1 with the reason and what to do when not.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const probes = [];
const add = (name, ok, detail, fix, required = true) => probes.push({ name, ok, required, detail, ...(ok ? {} : { fix }) });

const [major, minor] = process.versions.node.split(".").map(Number);
add("node", major > 20 || (major === 20 && minor >= 12), `Node ${process.versions.node}`, "Install Node.js 20.12 or newer.");

const git = spawnSync("git", ["--version"], { encoding: "utf8" });
add("git", git.status === 0, git.stdout.trim() || "not found", "Install git.");

const deps = existsSync(join(root, "node_modules", "@modelcontextprotocol", "sdk"));
add("dependencies", deps, deps ? "node_modules is installed" : "node_modules is missing", "Run npm ci.");

const newest = (dir) => {
  let best = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else best = Math.max(best, statSync(p).mtimeMs);
    }
  };
  if (existsSync(dir)) walk(dir);
  return best;
};
const cli = join(root, "dist", "cli.js");
const built = existsSync(cli);
const stale = built && newest(join(root, "src")) > statSync(cli).mtimeMs;
add("build", built && !stale, !built ? "dist/cli.js is missing" : stale ? "src/ changed after the last build" : "dist/ is newer than src/", "Run npm run build.");

const pkgVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
if (built) {
  const v = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  const printed = v.stdout.trim();
  add("cli", v.status === 0 && printed === pkgVersion, `node dist/cli.js --version printed "${printed}", package.json says ${pkgVersion}`, "Run npm run build, then rerun doctor.");
}

for (const [bin, use] of [
  ["tmux", "drives interactive setup in a pty"],
  ["asciinema", "records the setup session"],
  ["claude", "reads the Claude Code config setup wrote"],
  ["codex", "reads the Codex config setup wrote"],
  ["cursor-agent", "reads the Cursor config setup wrote"],
  ["gemini", "reads the Gemini CLI config setup wrote"],
]) {
  const found = spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" });
  add(bin, found.status === 0, found.status === 0 ? `${found.stdout.trim()} (${use})` : `not found (${use})`, `Optional. Without it, report that step as not verified.`, false);
}

const healthy = probes.every((p) => p.ok || !p.required);
if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify({ healthy, checkout: root, version: pkgVersion, probes }, null, 2) + "\n");
} else {
  for (const p of probes) process.stdout.write(`${p.ok ? "ok  " : p.required ? "FAIL" : "--  "} ${p.name.padEnd(13)} ${p.detail}${p.ok ? "" : `. ${p.fix}`}\n`);
  process.stdout.write(healthy ? `healthy: ${root} at version ${pkgVersion} is ready to drive.\n` : "not healthy: fix the FAIL lines above, then rerun doctor.\n");
}
process.exitCode = healthy ? 0 : 1;
