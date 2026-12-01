// On Windows people type paths with `\`, so `va checks add x --covers src\**` is a natural thing to run.
// Changed files come back from git with `/`. A cover typed with `\` must still select the check, and it
// is stored with `/` so the registry reads the same on every OS.
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, loadRegistry, upsertCheck } from "../src/core/checks.js";
import { matchesAny, matchesGlob } from "../src/core/glob.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

describe("covers typed with a backslash", () => {
  it.each([
    ["src/a.ts", "src\\**"],
    ["src/sim/b.ts", "src\\sim\\*.ts"],
    ["src/sim/b.ts", ".\\src\\**\\*.ts"],
    ["docs/x.md", "docs\\"],
    ["src\\sim\\b.ts", "src\\sim\\*.ts"],
  ])("%s matches %s", (path, pattern) => {
    expect(matchesGlob(path, pattern)).toBe(true);
    expect(matchesAny(path, [pattern])).toBe(true);
  });

  it("still leaves out files the pattern does not name", () => {
    expect(matchesGlob("lib/a.ts", "src\\**")).toBe(false);
    expect(matchesGlob("src/sim/b.ts", "src\\*.ts")).toBe(false);
  });

  it("are stored with / and select the check for a changed file", () => {
    const repo = makeRepo({ "src/a.ts": "a\n", "lib/b.ts": "b\n" });
    const { check } = upsertCheck(repo, { id: "unit", lane: "unit", command: "node -e 0", covers: ["src\\**", ".\\lib\\*.ts"] });
    expect(check.covers).toEqual(["src/**", "./lib/*.ts"]);
    expect(loadRegistry(repo).checks[0]!.covers).toEqual(["src/**", "./lib/*.ts"]);

    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    writeFiles(repo, { "src/a.ts": "changed\n" });
    expect(affectedChecks(repo).affected.map((a) => a.check.id)).toEqual(["unit"]);
  });
});
