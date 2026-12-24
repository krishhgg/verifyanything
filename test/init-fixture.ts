import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import { tempDir } from "./helpers.js";

const cli = join(import.meta.dirname, "../dist/cli.js");
export const packageFiles = {
  "package.json": JSON.stringify({ name: "calendar", version: "1.0.0", scripts: { test: "node --test" } }),
  "package-lock.json": JSON.stringify({ name: "calendar", lockfileVersion: 3, packages: { "": { name: "calendar", version: "1.0.0" } } }),
  "src/year.js": "module.exports = 1900;\n",
  "test/year.test.js": "require('node:assert/strict').equal(require('../src/year.js'), 1900);\n",
};

export function init(repo: string, ...args: string[]) {
  const home = tempDir();
  const r = spawnSync(process.execPath, [cli, "init", "--repo", repo, ...args], {
    cwd: home, env: { ...process.env, HOME: home, VA_HOME: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 20000,
  });
  return { code: r.status, text: r.stdout, err: r.stderr };
}

export function preview(repo: string, ...args: string[]) {
  const r = init(repo, "--json", "--dry-run", ...args);
  expect(r.code, r.err || r.text).toBe(0);
  return JSON.parse(r.text) as { changes: { path: string; diff: string }[]; notes: string[]; command: string; fingerprint: string };
}
