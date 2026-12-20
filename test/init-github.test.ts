import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "./helpers.js";
import { init, packageFiles, preview } from "./init-fixture.js";

afterAll(cleanupTemp);
const file = ".github/workflows/verify-anything.yml";
const read = (repo: string, path = file) => readFileSync(join(repo, path), "utf8");
const python = ["--github", "--python-version", "3.13.15", "--requirements", "ci/locked.txt"];
const pyFiles = { "ci/locked.txt": "# project tests\ndjango==5.2.2\n", "verify.py": "assert 1 == 1\n" };

function apply(repo: string, ...args: string[]) {
  const result = init(repo, "--yes", ...args);
  expect(result.code, result.text + result.err).toBe(0);
}

describe("GitHub project setup", () => {
  it("adds a reviewed workflow only on request and undoes just that batch", () => {
    const repo = makeRepo({ ...packageFiles, ".nvmrc": "v24.19.0\n" });
    apply(repo);
    expect(existsSync(join(repo, ".github"))).toBe(false);
    const p = preview(repo, "--github");
    expect(p.changes.map((c) => c.path)).toEqual([file]);
    expect(p.notes.join(" ")).toMatch(/branch (?:rules|protection)/i);
    expect(existsSync(join(repo, ".github"))).toBe(false);
    apply(repo, "--github", "--plan", p.fingerprint);
    const workflow = read(repo);
    expect(workflow).toContain("node-version: '24.19.0'");
    expect(workflow).toContain("npm ci --no-audit --no-fund");
    expect(workflow).toContain("run: ./verify.sh");
    expect(workflow).toContain("package-manager-cache: false");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("contents: read");
    expect(workflow).toMatch(/^  pull_request:/m);
    expect(workflow).toMatch(/^  merge_group:/m);
    expect(workflow).not.toMatch(/pull_request_target|secrets\.|paths:|paths-ignore:|: write|\bva\b|npx/);
    const actions = workflow.match(/uses: .+/g)!;
    expect(actions).toHaveLength(2);
    for (const a of actions) expect(a).toMatch(/^uses: actions\/(?:checkout|setup-node)@[a-f0-9]{40}(?: |$)/);
    expect(preview(repo, "--github").changes).toEqual([]);
    apply(repo, "--undo");
    expect(existsSync(join(repo, ".github"))).toBe(false);
    expect(read(repo, "verify.sh")).toContain("npm test");
    apply(repo, "--undo");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it.skipIf(process.platform === "win32")("fails the final job for a skipped, cancelled, failed or missing result", () => {
    const repo = makeRepo(packageFiles);
    apply(repo, "--github");
    const job = read(repo).split("\n  decision:\n")[1]!;
    expect(job).toContain("name: Verify Anything gate");
    expect(job).toContain("if: ${{ always() }}");
    expect(job).toContain("needs: [verify]");
    expect(job).toContain("RESULT: ${{ needs.verify.result }}");
    const command = job.match(/^\s*run: (.*)$/m)![1]!;
    for (const state of ["success", "failure", "cancelled", "skipped", "", "missing"]) {
      const result = spawnSync("sh", ["-e", "-c", command], { env: { RESULT: state } });
      expect(result.status, state).toBe(state === "success" ? 0 : 1);
    }
  });

  it("ties approval to pinned inputs and never runs or interpolates setup prose", () => {
    const repo = makeRepo(pyFiles);
    const args = [...python, "--prepare", "Use a virtual environment and run touch MARKER", "--", "python verify.py"];
    const p = preview(repo, ...args);
    writeFiles(repo, { "ci/locked.txt": "django==5.2.3\n" });
    expect(init(repo, "--yes", "--plan", p.fingerprint, ...args).code).toBe(1);
    expect(existsSync(join(repo, "verify.sh"))).toBe(false);
    apply(repo, ...args);
    const workflow = read(repo);
    expect(workflow).toMatch(/actions\/setup-python@[a-f0-9]{40}/);
    expect(workflow).toContain("python-version: '3.13.15'");
    expect(workflow).toContain("python -m pip install --no-cache-dir --disable-pip-version-check --no-deps -r ci/locked.txt");
    expect(workflow).toContain("python -m pip check");
    expect(workflow).not.toMatch(/MARKER|npm|verify\.py/);
    expect(read(repo, "AGENTS.md")).toContain("touch MARKER");
    expect(existsSync(join(repo, "MARKER"))).toBe(false);
  });

  it("keeps other workflows and refuses to replace a modified one", () => {
    const other = ".github/workflows/build.yml";
    const repo = makeRepo({ ...packageFiles, [other]: "name: Existing\n" });
    expect(preview(repo, "--github").notes.join(" ")).toContain(other);
    apply(repo, "--github");
    expect(read(repo, other)).toBe("name: Existing\n");
    writeFiles(repo, { [file]: "name: Custom\n" });
    expect(init(repo, "--yes", "--github").code).toBe(1);
    expect(init(repo, "--undo", "--yes").code).toBe(1);
    expect(read(repo)).toBe("name: Custom\n");
    expect(read(repo, other)).toBe("name: Existing\n");
  });

  it("ignores a status name in a workflow comment or step", () => {
    const path = ".github/workflows/tool.yml";
    const other = "# Keep Verify Anything gate advisory\njobs:\n  check:\n    steps:\n      - name: Verify Anything gate\n        run: npm test\n      - run: npm test\n        name: Verify Anything gate\n";
    const repo = makeRepo({ ...packageFiles, [path]: other });
    apply(repo, "--github");
    expect(read(repo, path)).toBe(other);
  });

  it("does not infer an npm test when the user selects Python", () => {
    const repo = makeRepo({ ...packageFiles, ...pyFiles });
    const result = init(repo, "--yes", ...python);
    expect(result.code).toBe(1);
    expect(result.text).toContain("after --");
    expect(existsSync(join(repo, "verify.sh"))).toBe(false);
    apply(repo, ...python, "--", "python verify.py");
    expect(read(repo, "verify.sh")).toContain("python verify.py");
  });

  it.each(["idna==3.10\n# optional\rcertifi>=2024", "idna==3.10\n--pre==1", "idna==3.10\n# note\u2028certifi>=2024",
    "# coding: unicode_escape\nidna==3.10\n# extra\\ncertifi>=2024",
    "# pins\n# -*- coding=unicode_escape -*-\nidna==3.10\n# extra\\ncertifi>=2024"])(
    "rejects a requirements entry that pip could read differently (%j)", (content) => {
      const repo = makeRepo({ ...pyFiles, "ci/locked.txt": content });
      const result = init(repo, "--yes", ...python, "--", "python verify.py");
      expect(result.code).toBe(1);
      expect(result.text).toContain("ci/locked.txt");
      expect(existsSync(join(repo, file))).toBe(false);
    },
  );

  it("refuses a competing status, deleted workflow or ignored destination before writing", () => {
    const configs: Record<string, string>[] = [
      { ".github/workflows/old.yaml": "jobs:\n  prior:\n    name: Verify Anything gate\n" },
      { ".gitignore": ".github/\n" }, { [file]: "name: Already exists\n" },
    ];
    for (const config of configs) {
      const repo = makeRepo({ ...packageFiles, ...config });
      if (file in config) git(repo, "rm", file);
      expect(init(repo, "--github", "--yes").code).toBe(1);
      expect(existsSync(join(repo, "verify.sh"))).toBe(false);
    }
  });

  it.each(['"name": Verify Anything gate', "name: 'Verify Anything gate'"])("finds a competing job with a quoted key or value (%s)", (entry) => {
    const repo = makeRepo({ ...packageFiles, ".github/workflows/other.yml": `jobs:\n  test: { ${entry}, runs-on: ubuntu-latest }\n` });
    const r = init(repo, "--github", "--yes");
    expect(r.code).toBe(1);
    expect(r.text).toContain("conflicting");
    expect(existsSync(join(repo, "verify.sh"))).toBe(false);
  });

  it("won't follow linked workflow directories", () => {
    const repo = makeRepo(packageFiles);
    const other = tempDir();
    symlinkSync(other, join(repo, ".github"), process.platform === "win32" ? "junction" : "dir");
    expect(init(repo, "--github", "--yes").code).toBe(1);
    expect(existsSync(join(other, "workflows"))).toBe(false);
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(false);
  });

  it("requires an exact runtime, reports conflicts and supports an explicit compatible pin", () => {
    const repo = makeRepo({ ...packageFiles, ".node-version": "22\n" });
    expect(init(repo, "--github", "--dry-run").text).toContain("--node-version");
    expect(init(repo, "--github", "--node-version", "24.19.0", "--dry-run").code).toBe(1);
    apply(repo, "--github", "--node-version", "22.22.0");
    expect(read(repo)).toContain("node-version: '22.22.0'");
    expect(read(repo, "AGENTS.md")).toContain("22.22.0");
  });

  it("gives version hints that agree with the project's numeric pins", () => {
    const node = makeRepo({ ...packageFiles, ".nvmrc": "22\n" });
    for (const args of [[], ["--node-version", "24.19.0"]]) {
      const result = init(node, "--dry-run", "--github", ...args);
      expect(result.code).toBe(1);
      expect(result.text).toMatch(/--node-version.*22\.x\.y/);
      expect(result.text).not.toContain("24.19.0");
    }
    const py = makeRepo({ ...pyFiles, ".python-version": "3.12\n" });
    const result = init(py, "--dry-run", ...python, "--", "python verify.py");
    expect(result.code).toBe(1);
    expect(result.text).toMatch(/--python-version.*3\.12\.x/);
    expect(result.text).not.toContain("3.13.15");
  });

  it("asks to reconcile incompatible runtime files before suggesting a release", () => {
    const repo = makeRepo({ ...packageFiles, ".nvmrc": "22.22.0\n", ".node-version": "24\n" });
    const result = init(repo, "--dry-run", "--github");
    expect(result.code).toBe(1);
    expect(result.text).toMatch(/\.nvmrc.*\.node-version|\.node-version.*\.nvmrc/);
    expect(result.text).not.toContain("22.22.0");
  });

  it("names the default Node runtime when there is no pin or override", () => {
    const repo = makeRepo(packageFiles);
    expect(preview(repo, "--github").notes.join(" ")).toMatch(/default.*24\.19\.0.*--node-version/i);
    expect(preview(repo, "--github", "--node-version", "22.22.0").notes.join(" ")).not.toContain("24.19.0");
  });

  it("acknowledges aliases, multiple runtimes and explicit patch overrides", () => {
    const repo = makeRepo({ ...packageFiles, ".nvmrc": "lts/iron\n" });
    expect(init(repo, "--github", "--dry-run").code).toBe(1);
    const npm = preview(repo, "--github", "--node-version", "20.19.0");
    expect(npm.notes.join(" ")).toMatch(/\.nvmrc.*20\.19\.0/);
    for (const pin of ["3.8.10\n3.11.4\n", "3.13.14\n"]) {
      const py = makeRepo({ ...pyFiles, ".python-version": pin });
      const result = preview(py, ...python, "--", "python verify.py");
      expect(result.notes.join(" ")).toMatch(/\.python-version.*3\.13\.15/);
      expect(result.changes.find((c) => c.path === file)?.diff).toContain("python-version: '3.13.15'");
    }
    const incompatible = makeRepo({ ...pyFiles, ".python-version": "3.12.4\n" });
    expect(init(incompatible, "--dry-run", ...python, "--", "python verify.py").code).toBe(1);
  });

  it("names untracked install inputs that need to travel with the workflow", () => {
    const repo = makeRepo(pyFiles);
    git(repo, "rm", "--cached", "ci/locked.txt");
    const args = [...python, "--", "python verify.py"];
    const before = preview(repo, ...args);
    expect(before.notes.join(" ")).toMatch(/Commit .*ci\/locked\.txt/);
    git(repo, "add", "ci/locked.txt");
    const after = preview(repo, ...args);
    expect(after.notes.join(" ")).not.toMatch(/Commit .*ci\/locked\.txt/);
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it("prepares locked npm dependencies when a check uses npx", () => {
    const repo = makeRepo(packageFiles);
    const result = preview(repo, "--github", "--", "npx --no-install vitest run");
    expect(result.changes.find((c) => c.path === file)?.diff).toContain("npm ci --no-audit");
  });

  it("rejects shell expressions, drifting requirements and unknown environments without writing", () => {
    const repo = makeRepo(pyFiles);
    for (const args of [
      ["--github"], ["--github", "--python-version", "3.12\nrun: echo hi"],
      ["--github", "--python-version", "3.12.1", "--requirements", "ci/locked.txt;echo hi"],
      ["--github", "--python-version", "3.12.1", "--requirements", "../locked.txt"],
      ["--github", "--node-version", "24.0.0"],
    ]) {
      expect(init(repo, ...args, "--yes", "--", "python verify.py").code, args.join(" ")).toBe(1);
    }
    for (const requirement of ["", "# no packages", "django>=3", "-r other.txt", "x @ https://example.org/wheel"]) {
      writeFiles(repo, { "ci/locked.txt": requirement });
      expect(init(repo, "--yes", ...python, "--", "python verify.py").code).toBe(1);
    }
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(false);
  });

  it("rejects mismatched flags", () => {
    const repo = makeRepo(packageFiles);
    for (const flags of [
      ["--node-version", "22.2.0"], ["--github", "--undo"], ["--github", "--requirements", "req.txt"],
      [...python, "--node-version", "22.2.0"],
    ]) expect(init(repo, ...flags).code).toBe(2);
  });
});
