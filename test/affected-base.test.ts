// `va affected` selects checks by the files changed since a base branch. With no base to compare with, it
// used to count only uncommitted changes, so committed work selected nothing and `va affected --run`
// passed without running a check. That happened in a shallow CI checkout of a PR branch, which often has
// no main ref, and on main itself in a repo with no remote, where the base is HEAD's own branch.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, syncCheck, upsertCheck } from "../src/core/checks.js";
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
