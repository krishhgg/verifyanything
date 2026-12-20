import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { matchesAny } from "../src/core/glob.js";
import type { Registry } from "../src/core/registry.js";
import { cleanupTemp, makeRepo } from "./helpers.js";
import { init, packageFiles } from "./init-fixture.js";

afterAll(cleanupTemp);

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const registry = () => JSON.parse(read(".verify/checks.json")) as Registry;

describe("project setup instructions", () => {
  it("points users from the setup promise to a registered check that exercises both workflows", () => {
    const row = read(".verify/PROMISES.md").split("\n").find((line) => line.startsWith("| `va init"));
    const id = row?.split("|")[3]?.trim().replaceAll("`", "");
    const check = registry().checks.find((entry) => entry.id === id);
    expect(check?.command).toContain("test/project-setup.test.ts");
    expect(check?.command).toContain("test/workflow-status.test.ts");
  });

  it("selects the root setup files without matching names in nested projects", () => {
    const covers = registry().checks.find((entry) => entry.id === "project-setup")!.covers;
    // A slash anywhere in a brace pattern makes its alternatives repo-relative.
    // Listing the root names separately would also select benchmark fixtures.
    for (const name of ["AGENTS.md", "README.md", "verify.sh", "package.json", "package-lock.json"]) {
      expect(matchesAny(name, covers), name).toBe(true);
      expect(matchesAny(`bench/regression/${name}`, covers), name).toBe(false);
    }
    for (const path of ["docs/github-checks.md", ".github/workflows/ci.yml", ".github/workflows/e2e.yml",
      ".verify/PROMISES.md", "src/core/init.ts", "src/core/initState.ts", "src/core/initGithub.ts",
      "test/init-fixture.ts", "test/project-setup.test.ts", "test/workflow-status.test.ts"]) {
      expect(matchesAny(path, covers), path).toBe(true);
    }
  });

  it("keeps the dependency lists used by npm ci in sync with the manifest", () => {
    const manifest = JSON.parse(read("package.json"));
    const lock = JSON.parse(read("package-lock.json")).packages;
    for (const group of ["dependencies", "devDependencies"]) {
      expect(lock[""][group]).toEqual(manifest[group]);
      for (const name of Object.keys(manifest[group])) {
        expect(lock[`node_modules/${name}`], name).toHaveProperty("version");
      }
    }
  });

  for (const file of ["README.md", "docs/github-checks.md"]) {
    it(`previews both GitHub examples in ${file} without writing a workflow`, () => {
      const text = read(file).replace(/[ \t]*\\\n[ \t]+/g, " ");
      const examples = text.split("\n").filter((line) => line.startsWith("va init --dry-run --github"));
      expect(examples).toHaveLength(2);
      // Only pass the documented flags and a fixed test command to the CLI. Never run Markdown as shell input.
      const node = examples.find((line) => !line.includes("--python-version"));
      const python = examples.find((line) => line.includes("--python-version"));
      expect(node).toMatch(/^va init --dry-run --github(?: --node-version \d+\.\d+\.\d+)?$/);
      expect(python).toMatch(/^va init --dry-run --github --python-version \d+\.\d+\.\d+ --requirements [\w./-]+ -- python -m unittest discover$/);
      const repo = makeRepo({ ...packageFiles, "ci/locked.txt": "idna==3.10\n", "requirements-dev.txt": "idna==3.10\n" });
      for (const example of examples) {
        const run = init(repo, "--json", ...example.split(" ").slice(2));
        expect(run.code, run.err || run.text).toBe(0);
        const plan = JSON.parse(run.text);
        const path = ".github/workflows/verify-anything.yml";
        const job = plan.changes.find((c: { path: string }) => c.path === path);
        expect(job?.diff).toContain("run: ./verify.sh");
        expect(job?.diff).toContain(example === python ? "python -m pip install" : "npm ci");
        expect(plan.command).toBe(example === python ? "python -m unittest discover" : "npm test");
        expect(existsSync(join(repo, path))).toBe(false);
      }
    });
  }
});
