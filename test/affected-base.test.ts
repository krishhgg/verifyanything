// `va affected` selects checks by the files changed since a base branch. With no base to compare with, it
// used to count only uncommitted changes, so committed work selected nothing and `va affected --run`
// passed without running a check. That happened in a shallow CI checkout of a PR branch, which often has
// no main ref, and on main itself in a repo with no remote, where the base is HEAD's own branch.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { performAffected } from "../src/core/affected.js";
import { affectedChecks, syncCheck, upsertCheck } from "../src/core/checks.js";
import { currentRun } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A repo with a check that fails once src/a.ts is broken, and a check on unrelated files. */
function withChecks(): string {
  const repo = makeRepo({ "src/a.ts": "ok\n", "docs/x.md": "x\n" });
  upsertCheck(repo, { id: "unit", lane: "unit", command: "grep -qx ok src/a.ts", covers: ["src/**"] });
  upsertCheck(repo, { id: "docs", lane: "rules", command: "true", covers: ["docs/**"] });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "checks");
  return repo;
}

describe("changes without a registered check", () => {
  it("names every unmapped path even when another check passes", () => {
    const repo = withChecks();
    writeFiles(repo, { "docs/x.md": "edited\n", "shared/century.js": "module.exports = false;\n" });
    const run = va(repo, "affected", "--base", "HEAD", "--run");
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("shared/century.js");
    expect(run.out).toContain("No check explicitly covers");
    expect(run.out).toMatch(/pass\s+docs/);
    const data = JSON.parse(va(repo, "affected", "--base", "HEAD", "--json").out);
    expect(data.unmapped).toEqual(["shared/century.js"]);
  });

  it("reports an empty selection as a gap without making diagnostic runs strict", () => {
    const repo = withChecks();
    writeFiles(repo, { "shared/century.js": "module.exports = false;\n" });
    const run = va(repo, "affected", "--base", "HEAD", "--run", "--json");
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out)).toMatchObject({ unmapped: ["shared/century.js"], results: [], selected: 0 });
    const text = va(repo, "affected", "--base", "HEAD", "--run").out;
    expect(text).toContain("No checks selected");
    expect(text).toContain("shared/century.js");
    expect(text).not.toContain("No files changed");
    expect(va(repo, "affected", "--base", "HEAD").code).toBe(0);
  });

  it("treats the registry as configuration without hiding source gaps", () => {
    const first = makeRepo({ "src/a.ts": "ok\n" });
    upsertCheck(first, { id: "unit", lane: "unit", command: "true", covers: ["src/**"] });
    const created = affectedChecks(first, "HEAD");
    expect(created.changed).toContain(".verify/.gitignore");
    expect(created.unmapped).toEqual([]);
    const repo = withChecks();
    upsertCheck(repo, { id: "lib", lane: "unit", command: "true", covers: ["lib/**"] });
    const registry = va(repo, "affected", "--base", "HEAD", "--run");
    expect(registry.code, registry.err).toBe(0);
    expect(registry.out).toContain("No checks selected");
    expect(registry.out).not.toContain("No files changed");
    expect(affectedChecks(repo, "HEAD")).toMatchObject({ changed: [".verify/checks.json"], unmapped: [] });
    upsertCheck(repo, { id: "always", lane: "unit", command: "true" });
    writeFiles(repo, { "shared/century.js": "module.exports = false;\n" });
    expect(affectedChecks(repo, "HEAD")).toMatchObject({ unmapped: ["shared/century.js"], affected: [{ check: { id: "always" } }] });
    upsertCheck(repo, { id: "full", lane: "unit", command: "true", covers: ["**"] });
    expect(affectedChecks(repo, "HEAD").unmapped).toEqual([]);
  });

  it.each(["removed", "empty"])("rejects an %s registry in affected runs and strict drift", (state) => {
    const repo = withChecks();
    if (state === "removed") rmSync(join(repo, ".verify/checks.json"));
    else writeFiles(repo, { ".verify/checks.json": JSON.stringify({ version: 1, checks: [] }) });
    const run = va(repo, "affected", "--base", "HEAD", "--run");
    expect(run.code, run.err).toBe(1);
    expect(run.out).toContain("No checks registered");
    expect(va(repo, "drift", "--strict").code).toBe(1);
    expect(va(repo, "drift").code).toBe(0);
  });

  it("distinguishes a clean comparison from an unverified change", () => {
    const repo = withChecks();
    const clean = va(repo, "affected", "--base", "HEAD", "--run");
    expect(clean.code, clean.err).toBe(0);
    expect(clean.out).toContain("No files changed");
    const fallback = JSON.parse(va(repo, "affected", "--json").out);
    expect(fallback.fallback).toContain("every check runs");
    expect(fallback.unmapped).toEqual([]);
  });
});

describe("strict affected checks", () => {
  function strict(repo: string, reason?: string, base = "HEAD") {
    const result = va(repo, "affected", "--strict", "--run", "--base", base, "--json");
    expect(result.code, result.err || result.out).toBe(reason ? 1 : 0);
    const data = JSON.parse(result.out);
    expect(data.issues.map((i: { code: string }) => i.code)).toEqual(reason ? expect.arrayContaining([reason]) : []);
    return data;
  }

  it("preserves a failed committed diff when the base shares history", () => {
    const repo = withChecks();
    git(repo, "config", "diff.algorithm", "bogus");
    const data = strict(repo, "base-unavailable", "HEAD^");
    expect(data.results).toEqual([]);
    expect(data.error).toMatch(/git diff failed .*diff\.algorithm/i);
    expect(data.error).not.toMatch(/no common history/i);
    expect(affectedChecks(repo, "HEAD^").affected).toHaveLength(2);
  });

  it("suggests fetching more history when the base really is unrelated", () => {
    const repo = withChecks();
    git(repo, "checkout", "-q", "--orphan", "unrelated");
    git(repo, "commit", "-qm", "unrelated history");
    expect(strict(repo, "base-unavailable", "main").error).toMatch(/no common history.*fetch/i);
  });

  it("blocks partial matches and empty selections before launching any checks", () => {
    const repo = withChecks();
    expect(strict(repo, "no-selection").results).toEqual([]);
    writeFiles(repo, { "shared/century.js": "broken\n", "src/a.ts": "ok\nok\n" });
    const partial = strict(repo, "unmapped");
    expect(partial.unmapped).toEqual(["shared/century.js"]);
    expect(partial.results).toEqual([]);
    const list = va(repo, "affected", "--base", "HEAD", "--strict");
    expect(list.code).toBe(1);
    expect(list.out).toContain("shared/century.js");
    upsertCheck(repo, { id: "unit", lane: "unit", command: "grep -qx ok src/a.ts", covers: ["src/**", "shared/**"] });
    expect(strict(repo).results).toMatchObject([{ checkId: "unit", result: { passed: true } }]);
    writeFiles(repo, { "src/a.ts": "bad\n" });
    expect(strict(repo, "failed").results[0].result.passed).toBe(false);
  });

  it("rejects changes to commands, lost paths and deletions hidden by the working tree", () => {
    const repo = withChecks();
    const saved = readFileSync(join(repo, ".verify/checks.json"), "utf8");
    writeFiles(repo, { "src/a.ts": "bad\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node -e \"require('fs').writeFileSync('launched','')\"", covers: ["src/**"] });
    expect(strict(repo, "changed-check").issues[0].checkId).toBe("unit");
    expect(existsSync(join(repo, "launched"))).toBe(false);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "grep -qx ok src/a.ts", covers: ["src/a.ts"] });
    strict(repo, "changed-check");
    writeFiles(repo, { ".verify/checks.json": JSON.stringify({ version: 1, checks: JSON.parse(saved).checks.filter((c: { id: string }) => c.id !== "unit") }) });
    strict(repo, "removed-check");
    git(repo, "commit", "-qm", "drop a check", "--", ".verify/checks.json");
    writeFiles(repo, { ".verify/checks.json": saved });
    expect(strict(repo, "removed-check", "HEAD~1").results).toEqual([]);
  });

  it("does not promote fallback, missing or unreadable registries to strict success", () => {
    const repo = withChecks();
    expect(va(repo, "affected", "--strict", "--run").code).toBe(1);
    strict(repo, "base-unavailable", "missing-branch");
    expect(strict(repo, "missing-registry", "HEAD~1").error).toContain("first");
    const saved = readFileSync(join(repo, ".verify/checks.json"), "utf8");
    for (const [value, code] of [["{", "invalid-registry"], ['{"version":1,"checks":[]}', "empty-registry"]] as const) {
      writeFiles(repo, { ".verify/checks.json": value });
      strict(repo, code);
      git(repo, "commit", "-qam", "bad baseline");
      writeFiles(repo, { ".verify/checks.json": saved });
      strict(repo, code);
    }
  });

  it("protects the staged registry even if the files on disk look intact", () => {
    const repo = withChecks();
    const path = ".verify/checks.json";
    const saved = readFileSync(join(repo, path), "utf8");
    writeFiles(repo, { "src/a.ts": "ok\nok\n" });
    git(repo, "add", "src/a.ts");
    git(repo, "rm", "-q", "--cached", path);
    expect(strict(repo, "missing-registry").results).toEqual([]);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "add", path);
    writeFiles(repo, { [path]: saved });
    expect(strict(repo, "changed-check").results).toEqual([]);
    git(repo, "add", path);
    expect(strict(repo).results).toHaveLength(1);
  });

  it("rechecks the staged registry after running a check", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "unit", lane: "unit", command: "git rm --cached .verify/checks.json", covers: ["src/**"] });
    git(repo, "commit", "-qam", "remove the registry during the check");
    writeFiles(repo, { "src/a.ts": "ok\nok\n" });
    expect(strict(repo, "changed-during-run").results[0].result.passed).toBe(true);
    for (const flags of [[], ["--close"]]) {
      const report = va(repo, "report", ...flags);
      expect(report.code, report.err).toBe(0);
      expect(report.out).toMatch(/### Not verified[\s\S]*Strict verification failed.*changed during verification/);
    }
  });

  it("saves the strict decision before a caller closes the report on the last result", async () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "unit", lane: "unit", command: "git rm --cached .verify/checks.json", covers: ["src/**"] });
    git(repo, "commit", "-qam", "remove the registry during the check");
    writeFiles(repo, { "src/a.ts": "changed" });
    let saved = "";
    const result = await performAffected(repo, {
      run: true, strict: true, base: "HEAD",
      onResult: () => { saved = buildReport(repo, { close: true }).markdown; },
    });
    expect(result.issues).toMatchObject([{ code: "changed-during-run" }]);
    expect(saved).toMatch(/Strict verification failed.*changed during verification/);
    expect(buildReport(repo, { runId: currentRun(repo).runId }).markdown).not.toContain("Strict verification failed");
  });

  it("rejects a successful Node run with only a skipped test", () => {
    const repo = withChecks();
    writeFiles(repo, { "example.cjs": "require('node:test').skip('calendar', () => {});\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test example.cjs", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "all skipped");
    writeFiles(repo, { "src/a.ts": "ok\nok\n" });
    const entry = strict(repo, "no-tests").results[0];
    expect(entry.result.passed).toBe(true);
    expect(entry.noTests).toContain("skipped 1");
    expect(va(repo, "report").out).toContain("runner reported no tests");
  });

  it("rejects a successful empty Python unittest suite", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node -e \"console.error('Ran 0 tests in 0.000s')\"", covers: ["src/**"] });
    git(repo, "commit", "-qam", "empty discovery");
    writeFiles(repo, { "src/a.ts": "ok\nok\n" });
    expect(strict(repo, "no-tests").results[0].result.passed).toBe(true);
  });

  it("requires more detail when quiet Python output cannot distinguish skipped cases", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node -e \"console.error('Ran 1 test in 0.001s\\n\\nOK (skipped=1)')\"", covers: ["src/**"] });
    git(repo, "commit", "-qam", "quiet discovery");
    writeFiles(repo, { "src/a.ts": "ok\nok\n" });
    const data = strict(repo, "unconfirmed-tests");
    expect(data.error).toContain("verbose");
    expect(data.results[0].noTests).toBeUndefined();
  });

  it("withholds credit for a successful empty suite and a reproduced bug", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "empty", lane: "unit", command: "node -e \"console.log('# tests 0'); console.log('tail\\n'.repeat(500))\"", covers: ["lib/**"] });
    upsertCheck(repo, { id: "bug", lane: "unit", command: "node -e \"console.log('bug');process.exit(1)\"", covers: ["bug/**"], reproduces: "known failure", expect: "bug" });
    git(repo, "commit", "-qam", "more checks");
    writeFiles(repo, { "lib/new.js": "x" });
    expect(strict(repo, "no-tests").results[0].result.passed).toBe(true);
    expect(va(repo, "report").out).toContain("runner reported no tests");
    writeFiles(repo, { "bug/new.js": "x" });
    const data = strict(repo, "reproduction");
    expect(data.results).toHaveLength(2);
  });

  it("runs the selected definitions and rejects a rewrite during the run", () => {
    const repo = withChecks();
    writeFiles(repo, { "rewrite.cjs": [
      "const fs = require('fs');",
      "const file = '.verify/checks.json';",
      "const registry = JSON.parse(fs.readFileSync(file));",
      "registry.checks.find(c => c.id === 'z').command = 'node wrong.cjs';",
      "fs.writeFileSync(file, JSON.stringify(registry));",
    ].join("\n"), "wrong.cjs": "require('fs').writeFileSync('ran-wrong', 'yes')" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "node rewrite.cjs", covers: ["lib/**"] });
    upsertCheck(repo, { id: "z", lane: "unit", command: "node -e 0", covers: ["lib/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "checks");
    writeFiles(repo, { "lib/new.js": "x" });
    const result = strict(repo, "changed-during-run");
    expect(result.results).toMatchObject([{ checkId: "a" }, { checkId: "z", command: "node -e 0" }]);
    expect(existsSync(join(repo, "ran-wrong"))).toBe(false);
  });

  it("rejects changes to checked files even if the command exits successfully", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "write", lane: "unit", command: "node -e \"require('fs').writeFileSync('src/a.ts','bad')\"", covers: ["lib/**"] });
    git(repo, "commit", "-qam", "add writer");
    writeFiles(repo, { "lib/new.js": "x" });
    strict(repo, "changed-during-run");
  });

  it("rejects new uncovered files even when local proof freshness ignores them", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "notes", lane: "unit", command: "node -e \"require('fs').writeFileSync('AGENTS.md','new instructions')\"", covers: ["src/**"] });
    git(repo, "commit", "-qam", "write notes");
    writeFiles(repo, { "src/a.ts": "ok\nok\n" });
    strict(repo, "changed-during-run");
  });

  it("does not infer a passing suite from truncated output", () => {
    const repo = withChecks();
    upsertCheck(repo, { id: "long", lane: "unit", command: "node -e \"console.log('x'.repeat(17 * 1024 * 1024));console.log('# tests 0')\"", covers: ["lib/**"] });
    git(repo, "commit", "-qam", "verbose command");
    writeFiles(repo, { "lib/new.js": "x" });
    strict(repo, "incomplete-output");
    expect(va(repo, "report").out).toContain("output truncated");
  });
});

describe("va affected with no base to compare with", () => {
  it("runs every check in a shallow checkout of a PR branch that has no base ref", () => {
    const repo = withChecks();
    const origin = tempDir("va-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "-b", "feat");
    writeFiles(repo, { "src/a.ts": "broken\n" });
    git(repo, "commit", "-qam", "break a.ts");
    git(repo, "push", "-q", "origin", "feat");

    const ci = join(tempDir("va-ci-"), "ci");
    git(tempDir(), "clone", "-q", "--depth", "1", "--branch", "feat", `file://${origin}`, ci);
    const res = affectedChecks(ci);
    expect(res.base).toBeUndefined();
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs", "unit"]);
    expect(res.affected.find((a) => a.check.id === "unit")!.because[0]).toBe(
      "no base branch to compare with (no origin/HEAD, origin/main, origin/master, main, or master), so every check runs. Pass a base ref to select checks by changed files. A shallow checkout needs the base fetched first, as in git fetch origin main.",
    );
    const run = va(ci, "affected", "--run");
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/FAIL \(exit 1\) unit/);
    const strict = va(ci, "affected", "--strict", "--run");
    expect(strict.code).toBe(1);
    expect(strict.out).toMatch(/no base branch|shallow checkout/i);
    expect(strict.out).not.toContain("every check runs");
  });

  it("runs every check on main in a repo with no remote, where main is both HEAD and the base", () => {
    const repo = withChecks();
    writeFiles(repo, { "src/a.ts": "broken\n" });
    git(repo, "commit", "-qam", "break a.ts");
    const res = affectedChecks(repo);
    expect(res.base).toBe("main");
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs", "unit"]);
    expect(res.affected.find((a) => a.check.id === "unit")!.because[0]).toBe(
      "HEAD is at main, the base itself, so commits on it cannot be told from the base and every check runs. Pass a base ref to compare with an earlier commit, or HEAD to select by uncommitted changes only.",
    );
    expect(va(repo, "affected", "--run").code).toBe(1);
    const strict = va(repo, "affected", "--strict", "--run");
    expect(strict.code).toBe(1);
    expect(strict.out).toMatch(/HEAD is at main.*--base HEAD/);
    expect(strict.out).not.toContain("every check runs");
  });

  it("selects by uncommitted changes when HEAD is passed as the base", () => {
    const repo = withChecks();
    writeFiles(repo, { "docs/x.md": "changed\n" });
    const res = affectedChecks(repo, "HEAD");
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs"]);
    expect(res.unaffected.map((c) => c.id)).toEqual(["unit"]);
  });

  it("still selects by the branch's changes when the base is another branch", () => {
    const repo = withChecks();
    git(repo, "checkout", "-q", "-b", "feat");
    writeFiles(repo, { "docs/x.md": "changed\n" });
    git(repo, "commit", "-qam", "change docs");
    const res = affectedChecks(repo);
    expect(res.base).toBe("main");
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs"]);
  });
});

// The base is found by name: origin/HEAD or origin/main when a remote exists. On main with a remote, as in
// CI on a push to main, the base and HEAD are the same commit under different names, and a detached HEAD
// has no branch name at all. Comparing names missed both, so affected counted only uncommitted changes.
describe("va affected when HEAD is the base's commit under another name", () => {
  /** withChecks() with main pushed to a remote, then a commit that breaks unit, pushed too. */
  function pushedBreak(): string {
    const repo = withChecks();
    const origin = tempDir("va-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "-u", "origin", "main");
    writeFiles(repo, { "src/a.ts": "broken\n" });
    git(repo, "commit", "-qam", "break a.ts");
    git(repo, "push", "-q");
    return repo;
  }

  it("runs every check on main when origin/main is the same commit", () => {
    const repo = pushedBreak();
    const res = affectedChecks(repo);
    expect(res.base).toBe("origin/main");
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs", "unit"]);
    expect(res.affected[0]!.because[0]).toBe(
      "HEAD is at origin/main, the base itself, so commits on it cannot be told from the base and every check runs. Pass a base ref to compare with an earlier commit, or HEAD to select by uncommitted changes only.",
    );
    const run = va(repo, "affected", "--run");
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/FAIL \(exit 1\) unit/);
  });

  it("runs every check on a detached HEAD at the base's tip with no remote", () => {
    const repo = withChecks();
    writeFiles(repo, { "src/a.ts": "broken\n" });
    git(repo, "commit", "-qam", "break a.ts");
    git(repo, "checkout", "-q", "--detach");
    expect(affectedChecks(repo).affected.map((a) => a.check.id)).toEqual(["docs", "unit"]);
    expect(va(repo, "affected", "--run").code).toBe(1);
  });

  it("runs every check when HEAD is behind the base", () => {
    const repo = pushedBreak();
    git(repo, "checkout", "-q", "--detach", "HEAD~1");
    const res = affectedChecks(repo);
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs", "unit"]);
    expect(res.affected[0]!.because[0]).toMatch(/^HEAD is behind origin\/main, the base, so/);
  });

  it("still selects by the branch's changes on a branch ahead of origin/main", () => {
    const repo = pushedBreak();
    git(repo, "checkout", "-q", "-b", "feat");
    writeFiles(repo, { "docs/x.md": "changed\n" });
    git(repo, "commit", "-qam", "change docs");
    const res = affectedChecks(repo);
    expect(res.base).toBe("origin/main");
    expect(res.affected.map((a) => a.check.id)).toEqual(["docs"]);
  });
});

// Some MCP clients send "" for an argument the model left out, as the server's repoOf notes, and a script
// can pass --base "$BASE" with BASE unset. An empty base or ref means the same as leaving it out.
describe("an empty base or ref", () => {
  function onBranch(): string {
    const repo = withChecks();
    git(repo, "checkout", "-q", "-b", "feat");
    writeFiles(repo, { "src/a.ts": "changed\n" });
    git(repo, "commit", "-qam", "change a.ts");
    return repo;
  }

  it.each([[""], ["  "]])("picks the default base for affected when the base is %j", (base) => {
    const repo = onBranch();
    const res = affectedChecks(repo, base);
    expect(res.base).toBe("main");
    expect(res.affected.map((a) => a.check.id)).toEqual(["unit"]);
    const r = va(repo, "affected", "--base", base);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Base: main.");
    expect(r.out).not.toContain("no base branch");
  });

  it("syncs at HEAD when the ref is empty", () => {
    const repo = onBranch();
    const head = git(repo, "rev-parse", "HEAD");
    expect(syncCheck(repo, "unit", "").syncCommit).toBe(head);
    const r = va(repo, "checks", "sync", "docs", "--ref", "");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`docs now syncs at ${head.slice(0, 10)}.`);
  });
});
