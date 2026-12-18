#!/usr/bin/env node
// Follows .agents/skills/verify-verifyanything the way an agent does, with its own helpers, and fails
// on the first step whose result differs from what the skill says:
//   Doctor reports healthy; the fixture comes out the same every time; a can-fail drive from the map
//   catches its break and restores the file; the MCP helper lists 18 tools and 3 prompts;
//   `va drift` finds no problem in the skill or its feature map; every scripted check the map names exists;
//   Cleanup removes only what the fixture made.
//
// Usage: npm run build && node scripts/e2e-verify-skill.mjs
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = join(ROOT, ".agents", "skills", "verify-verifyanything");
const HELP = join(SKILL, "scripts");
const CLI = join(ROOT, "dist", "cli.js");
const made = [];

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, args, { cwd: opts.cwd ?? ROOT, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function fail(step, why, r) {
  process.stderr.write(`FAIL ${step}: ${why}\n${r ? `${r.out}${r.err}` : ""}`);
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}

function ok(step) {
  process.stdout.write(`ok   ${step}\n`);
}

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// Doctor
let r = run([join(HELP, "doctor.mjs")]);
if (r.code !== 0 || !r.out.includes("healthy: ")) fail("doctor", "did not report healthy", r);
ok("doctor reports healthy");

// Launch: two fixtures, same commit.
const fixtures = [1, 2].map(() => {
  const res = run([join(HELP, "fixture.mjs"), "--json"]);
  if (res.code !== 0) fail("fixture", "exited non-zero", res);
  const f = JSON.parse(res.out);
  made.push(f.root);
  return f;
});
const [fx, other] = fixtures;
for (const p of [fx.repo, fx.origin, fx.home, join(fx.home, ".claude.json"), join(fx.home, ".codex", "config.toml"), join(fx.home, ".cursor", "mcp.json"), join(fx.home, ".gemini", "settings.json")]) {
  if (!existsSync(p)) fail("fixture", `${p} is missing`);
}
const head = (repo) => spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(head(fx.repo)) || head(fx.repo) !== head(other.repo)) fail("fixture", `HEAD differs between fixtures: ${head(fx.repo)} vs ${head(other.repo)}`);
ok(`fixture HEAD is ${head(fx.repo).slice(0, 10)} every time`);

// Drive: the can-fail recipe from features/can-fail.md.
r = run([CLI, "checks", "add", "unit", "--repo", fx.repo, "--lane", "unit", "--covers", "src/**", "--covers", "test/**", "--sync", "--", "npm", "test"]);
if (r.code !== 0) fail("checks add", "exited non-zero", r);
const file = join(fx.repo, "src", "calendar.js");
const before = sha(file);
r = run([CLI, "can-fail", "--repo", fx.repo, "--check", "unit", "--edit", file, "--find", "if (year % 100 === 0) return false;", "--replace", "", "--describe", "the century rule is removed"]);
if (r.code !== 0 || !r.out.includes("can fail unit") || !r.out.includes("files restored: yes")) fail("can-fail", "the recipe's break was not caught", r);
if (sha(file) !== before) fail("can-fail", "src/calendar.js was not restored byte for byte");
ok("can-fail catches the century-rule break and restores calendar.js");

// Drive: the MCP helper.
r = run([join(HELP, "mcp-call.mjs"), "list", "--repo", fx.repo]);
if (r.code !== 0) fail("mcp-call list", "exited non-zero", r);
const listed = JSON.parse(r.out);
if (listed.tools.length !== 18 || listed.prompts.length !== 3) fail("mcp-call list", `got ${listed.tools.length} tools and ${listed.prompts.length} prompts`, r);
r = run([join(HELP, "mcp-call.mjs"), "call", "run_check", '{"checkId":"missing"}', "--repo", fx.repo]);
if (r.code !== 1 || !r.out.includes('No check "missing"')) fail("mcp-call call", "a tool error did not exit 1 with the message", r);
ok("mcp-call lists 18 tools and 3 prompts, and a tool error exits 1");

// The skill and its feature map are well formed.
r = run([CLI, "drift", "--json"]);
if (r.code !== 0) fail("drift", "exited non-zero", r);
const problems = JSON.parse(r.out).featureMaps.filter((f) => f.skill.endsWith("verify-verifyanything"));
if (problems.length) fail("drift", problems.map((p) => p.issue).join("; "));
ok("va drift finds no problem in the skill or its feature map");

// The feature map names only scripted checks that exist, so a renamed or deleted test cannot hide in it.
const map = readFileSync(join(SKILL, "features", "README.md"), "utf8");
const named = [...new Set([...map.matchAll(/`((?:test|scripts)\/[^`\s]+\.(?:ts|mjs|js))`/g)].map((m) => m[1]))];
if (!named.length) fail("feature map", "features/README.md names no scripted checks");
// Tests and repo scripts resolve from the repo root; the skill's own helpers, such as scripts/doctor.mjs, from the skill.
const missing = named.filter((f) => !existsSync(join(ROOT, f)) && !existsSync(join(SKILL, f)));
if (missing.length) fail("feature map", `features/README.md names scripted checks that do not exist: ${missing.join(", ")}`);
ok(`the feature map names ${named.length} scripted checks, and each exists`);

// Cleanup removes the fixture and refuses anything else.
const stranger = mkdtempSync(join(tmpdir(), "va-not-a-fixture-"));
made.push(stranger);
r = run([join(HELP, "cleanup.mjs"), stranger]);
if (r.code === 0 || !existsSync(stranger)) fail("cleanup", "removed a directory fixture.mjs did not make", r);
for (const f of fixtures) {
  r = run([join(HELP, "cleanup.mjs"), f.root]);
  if (r.code !== 0 || existsSync(f.root)) fail("cleanup", `did not remove ${f.root}`, r);
}
rmSync(stranger, { recursive: true, force: true });
ok("cleanup removes fixtures and refuses other directories");
