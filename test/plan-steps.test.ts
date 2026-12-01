// The plan's steps are commands an agent pastes into a shell. These tests paste them into bash as written,
// with `va` on PATH as this checkout's build, and check that the result does what the step says.
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

afterAll(cleanupTemp);

/** A folder holding a `va` that runs this checkout's build, to put first on PATH. */
function vaOnPath(): string {
  const dir = tempDir("va-bin-");
  writeFileSync(join(dir, "va"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  chmodSync(join(dir, "va"), 0o755);
  return dir;
}

function bash(cwd: string, script: string, bin: string): { code: number | null; out: string } {
  const r = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1" } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** The `va checks add` command in the unit lane's first step. */
function unitRegisterCommand(repo: string, bin: string): string {
  const plan = JSON.parse(bash(repo, "va plan --json", bin).out) as { lanes: { lane: string; steps: string[] }[] };
  const step = plan.lanes.find((l) => l.lane === "unit")!.steps[0]!;
  const cmd = (/`(va checks add [^`]+)`/.exec(step) ?? /(va checks add .*)$/.exec(step))?.[1];
  expect(cmd, step).toBeDefined();
  return cmd!;
}

/** Commits the registry, breaks `file` on a branch, and runs `va affected --base main --run`. */
function breakAndRunAffected(repo: string, bin: string, file: string, broken: string): { code: number | null; out: string } {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "register the unit check");
  git(repo, "checkout", "-q", "-b", "fix");
  writeFileSync(join(repo, file), broken);
  git(repo, "commit", "-q", "-a", "-m", "break it");
  return bash(repo, "va affected --base main --run", bin);
}

const ADD_TEST = [
  "const test = require('node:test');",
  "const assert = require('node:assert');",
  "test('add', () => assert.equal(require('../lib/add').add(1, 2), 3));",
  "",
].join("\n");

describe.skipIf(process.platform === "win32")("the plan's unit step, pasted into bash", () => {
  it("registers a check that va affected --run selects and fails when code outside src/ breaks", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "covers", scripts: { test: "node --test" } }),
      "lib/add.js": "exports.add = (a, b) => a + b;\n",
      "test/add.test.js": ADD_TEST,
    });
    const bin = vaOnPath();
    const added = bash(repo, unitRegisterCommand(repo, bin), bin);
    expect(added.code, added.out).toBe(0);
    const affected = breakAndRunAffected(repo, bin, "lib/add.js", "exports.add = (a, b) => a - b;\n");
    expect(affected.out).not.toMatch(/No registered check covers the changed files/);
    expect(affected.code, affected.out).not.toBe(0);
  });

  it("replaces the covers of a unit check that already exists", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "covers", scripts: { test: "node --test" } }),
      "lib/add.js": "exports.add = (a, b) => a + b;\n",
      "test/add.test.js": ADD_TEST,
      // A folder name a cover cannot name, so the step covers every file.
      "[id]/page.js": "module.exports = 1;\n",
    });
    const bin = vaOnPath();
    expect(bash(repo, "va checks add unit --lane unit --covers 'old/**' -- npm test", bin).code).toBe(0);
    const added = bash(repo, unitRegisterCommand(repo, bin), bin);
    expect(added.code, added.out).toBe(0);
    const affected = breakAndRunAffected(repo, bin, "lib/add.js", "exports.add = (a, b) => a - b;\n");
    expect(affected.out).not.toMatch(/No registered check covers the changed files/);
    expect(affected.code, affected.out).not.toBe(0);
  });

  it("registers a workspace package's test script that runs from its own folder", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
      "packages/core/package.json": JSON.stringify({ name: "@mono/core", version: "1.0.0", scripts: { test: "node --test" } }),
      "packages/core/lib/add.js": "exports.add = (a, b) => a + b;\n",
      "packages/core/test/add.test.js": ADD_TEST,
    });
    const bin = vaOnPath();
    const added = bash(repo, unitRegisterCommand(repo, bin), bin);
    expect(added.code, added.out).toBe(0);
    const ran = bash(repo, "va run --check unit", bin);
    expect(ran.code, ran.out).toBe(0);
    const affected = breakAndRunAffected(repo, bin, "packages/core/lib/add.js", "exports.add = (a, b) => a - b;\n");
    expect(affected.code, affected.out).not.toBe(0);
  });
});

describe.skipIf(process.platform === "win32")("commands the survey and plan print, pasted into bash", () => {
  it("run in a package whose folder and bin names hold spaces", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "spaces", private: true, workspaces: ["web app"] }),
      "web app/package.json": JSON.stringify({ name: "web-app", bin: { wa: "bin/run me.js" }, scripts: { test: "node --test" } }),
      "web app/bin/run me.js": "console.log('ran');\n",
      "web app/lib/add.js": "exports.add = (a, b) => a + b;\n",
      "web app/test/add.test.js": ADD_TEST,
    });
    const bin = vaOnPath();
    const survey = JSON.parse(bash(repo, "va survey --json", bin).out) as { commands: { purpose: string; command: string }[] };
    const launch = survey.commands.find((c) => c.purpose === "launch")!.command;
    const launched = bash(repo, launch, bin);
    expect(launched.out, launch).toBe("ran\n");
    const plan = JSON.parse(bash(repo, "va plan --json", bin).out) as { rulesSection: string };
    const tests = /- Tests: `([^`]+)`/.exec(plan.rulesSection)![1]!;
    const tested = bash(repo, tests, bin);
    expect(tested.code, `${tests}\n${tested.out}`).toBe(0);
    expect(bash(repo, unitRegisterCommand(repo, bin), bin).code).toBe(0);
    const ran = bash(repo, "va run --check unit", bin);
    expect(ran.code, ran.out).toBe(0);
  });
});
