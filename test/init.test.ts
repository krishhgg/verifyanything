import { chmodSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "./helpers.js";
import { init, packageFiles, preview } from "./init-fixture.js";

afterAll(cleanupTemp);

describe("repo initialization preview", () => {
  it("shows the standalone command and setup without running scripts or writing files", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Existing text stays private.\r\n", ".nvmrc": "24.19.0\n" });
    const first = preview(repo, "--covers", "src/**");
    expect(first).toEqual(preview(repo, "--covers", "src/**"));
    expect(first.changes.map((c) => c.path).sort()).toEqual([".verify/.gitignore", ".verify/checks.json", "AGENTS.md", "CLAUDE.md", "GEMINI.md", "verify.sh"]);
    const diff = (name: string) => first.changes.find((c) => c.path === name)!.diff;
    expect(first.command).toBe("npm test");
    expect(diff("verify.sh")).toContain("npm test");
    expect(diff("AGENTS.md")).toContain("./verify.sh");
    expect(diff("AGENTS.md")).toContain("npm ci");
    expect(diff("AGENTS.md")).toContain("24.19.0");
    expect(diff("CLAUDE.md")).toContain("@AGENTS.md");
    expect(diff(".verify/checks.json")).toContain("src/**");
    expect(JSON.stringify(first)).not.toContain("Existing text stays private");
    expect(diff("AGENTS.md")).toContain("When you add a check");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(existsSync(join(repo, ".verify"))).toBe(false);
    const text = init(repo, "--dry-run").text;
    expect(text).toContain("+++ b/verify.sh");
    expect(text).toContain("No files changed");
  });

  it("keeps a native gate, client imports, CI and the existing registry", () => {
    const repo = makeRepo({
      "verify.sh": "#!/bin/sh\npython -m unittest\n",
      "CLAUDE.md": "My notes\n@AGENTS.md\n",
      "AGENTS.md": "Run ./verify.sh for each change.\n",
      "lib/AGENTS.md": "Keep this rule.\n",
      ".github/workflows/custom.yml": "name: existing\n",
      ".verify/checks.json": JSON.stringify({ version: 1, checks: [{ id: "other", lane: "unit", command: "python -m unittest", covers: [] }] }),
    });
    chmodSync(join(repo, "verify.sh"), 0o755);
    const p = preview(repo);
    expect(p.command).toBe("./verify.sh");
    for (const path of ["AGENTS.md", "verify.sh", "CLAUDE.md", ".verify/checks.json", ".github/workflows/custom.yml"]) {
      expect(p.changes.map((c) => c.path)).not.toContain(path);
    }
    expect(p.notes.join(" ")).toContain("lib/AGENTS.md");
  });

  it("accepts a native command and preparation instructions without executing them", () => {
    const repo = makeRepo({ "run.py": "raise SystemExit(1)\n" });
    const p = preview(repo, "--prepare", "Use the local Python 3.13 environment.", "--", "python", "run.py", "name with spaces");
    expect(p.command).toBe("python run.py 'name with spaces'");
    expect(p.changes.find((c) => c.path === "AGENTS.md")?.diff).toContain("Python 3.13");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it.each(["no test", "placeholder", "mixed locks", "unlocked", "empty suite", "custom rules", "invalid registry"])("blocks %s without inventing a check", (kind) => {
    const files: Record<string, string> = { ...packageFiles };
    if (kind === "no test") files["package.json"] = "{}";
    if (kind === "placeholder") files["package.json"] = JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } });
    if (kind === "mixed locks") files["pnpm-lock.yaml"] = "lockfileVersion: 9";
    if (kind === "unlocked") delete files["package-lock.json"];
    if (kind === "empty suite") delete files["test/year.test.js"];
    if (kind === "custom rules") files["AGENTS.md"] = "## Verification\nRun a private command.\n";
    if (kind === "invalid registry") files[".verify/checks.json"] = "{";
    const repo = makeRepo(files);
    const r = init(repo, "--dry-run", "--json");
    expect(r.code, r.text || r.err).toBe(1);
    expect(JSON.parse(r.text).blockers.length).toBeGreaterThan(0);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("refuses a linked target or ancestor and never includes the target's text", () => {
    const outside = tempDir();
    writeFiles(outside, { "original": "private outsider text" });
    for (const path of ["AGENTS.md", ".verify"]) {
      const repo = makeRepo(packageFiles);
      symlinkSync(path === ".verify" ? outside : join(outside, "original"), join(repo, path), path === ".verify" ? "junction" : "file");
      const r = init(repo, "--dry-run", "--json");
      expect(r.code, r.text || r.err).toBe(1);
      expect(r.text).toContain(path);
      expect(r.text).not.toContain("private outsider text");
      expect(readFileSync(join(outside, "original"), "utf8")).toBe("private outsider text");
    }
  });

  it.each([
    ["a no-op check", "echo done && exit 0"],
    ["a shell containing only a no-op", "sh -c 'echo starting'"],
    ["a recursive check", "sh ./verify.sh"],
    ["a recursive check in a shell", "sh -c './verify.sh'"],
    ["a shell with no visible command", 'sh -c "$CHECK"'],
    ["a check that needs the launcher", "npm test && va drift"],
    ["empty npm discovery", "npm test"],
    ["empty Node discovery", "node --test"],
  ])("refuses %s even when supplied explicitly", (_name, command) => {
    const repo = makeRepo({ "package.json": packageFiles["package.json"], "package-lock.json": packageFiles["package-lock.json"] });
    const r = init(repo, "--dry-run", "--json", "--", command);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.text).changes).toEqual([]);
  });

  it("refuses a placeholder gate and an existing empty registry without replacing either", () => {
    const repo = makeRepo({ ...packageFiles, "verify.sh": "#!/bin/sh\nset -eu\ntrue\n" });
    chmodSync(join(repo, "verify.sh"), 0o755);
    expect(init(repo, "--dry-run").text).toMatch(/Blocked: .*placeholder/);
    writeFiles(repo, { "verify.sh": "#!/bin/sh\nnpm test\n", ".verify/checks.json": '{"version":1,"checks":[]}' });
    const r = init(repo, "--dry-run");
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/Blocked: .*empty.*va checks add/i);
    expect(readFileSync(join(repo, ".verify/checks.json"), "utf8")).toBe('{"version":1,"checks":[]}');
  });

  it("names ignored project files that would disappear on a fresh checkout", () => {
    const repo = makeRepo({ ...packageFiles, ".gitignore": ".verify/\nverify.sh\n" });
    const r = init(repo, "--dry-run", "--json");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.text).blockers[0]).toMatch(/ignore.*verify\.sh.*\.verify\/checks\.json/i);
  });

  it("rejects a deleted tracked gate instead of quietly recreating it", () => {
    const repo = makeRepo({ ...packageFiles, "verify.sh": "#!/bin/sh\nnpm run custom\n" });
    git(repo, "rm", "-q", "verify.sh");
    const r = init(repo, "--dry-run", "--json");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.text).blockers[0]).toMatch(/verify\.sh.*(delet|missing)/i);
  });

  it("binds the preview to the gate it will recommend, including existing gates", () => {
    const repo = makeRepo({ "verify.sh": "#!/bin/sh\npython -m unittest\n" });
    chmodSync(join(repo, "verify.sh"), 0o755);
    const first = preview(repo);
    writeFiles(repo, { "verify.sh": "#!/bin/sh\npython -m unittest -v\n" });
    expect(preview(repo).fingerprint).not.toBe(first.fingerprint);
  });

  it.each(["sh ./verify.sh", "va drift", "npx verifyanything drift"])("declines the indirect npm script %s", (test) => {
    const repo = makeRepo({ ...packageFiles, "package.json": JSON.stringify({ scripts: { test } }) });
    expect(init(repo, "--dry-run").text).toMatch(/Blocked: .*standalone/);
  });

  it("keeps the contents of a malformed registry out of both output formats", () => {
    const marker = "zQ8n3Sy";
    const repo = makeRepo({ ...packageFiles, ".verify/checks.json": marker + "-registry-data" });
    for (const args of [[], ["--json"]]) {
      const r = init(repo, "--dry-run", ...args);
      expect(r.code).toBe(1);
      expect(r.text).toContain(".verify/checks.json");
      expect(r.text + r.err).not.toContain(marker);
    }
  });

  it("checks Node default discovery even through an npm script", () => {
    const repo = makeRepo({ ...packageFiles, "src/year.spec.js": "throw new Error()\n" });
    git(repo, "rm", "-q", "test/year.test.js");
    for (const args of [[], ["--", "node", "--test"]]) {
      expect(init(repo, "--dry-run", ...args).code).toBe(1);
    }
    writeFiles(repo, { "src/test-year.mjs": "import 'node:test'\n" });
    expect(preview(repo).command).toBe("npm test");
  });

  it("keeps Node default discovery with reporter options and honors explicit files", () => {
    const repo = makeRepo({ ...packageFiles, "src/foo.spec.js": "throw new Error('should fail')\n" });
    git(repo, "rm", "-q", "test/year.test.js");
    for (const flags of ["--test-reporter=spec", "--test-reporter spec", '--test-name-pattern "my example" --test-reporter tap']) {
      const script = `node --test ${flags}`;
      writeFiles(repo, { "package.json": JSON.stringify({ scripts: { test: script } }) });
      expect(init(repo, "--dry-run").code, script).toBe(1);
      expect(init(repo, "--dry-run", "--", script).code, script).toBe(1);
      expect(preview(repo, "--", script + " src/foo.spec.js").command).toBe(script + " src/foo.spec.js");
    }
    writeFiles(repo, { "-foo.spec.js": "throw new Error('should fail')\n" });
    const explicit = "node --test --test-reporter=spec -- -foo.spec.js";
    expect(preview(repo, "--", explicit).command).toBe(explicit);
  });

  it("refuses a no-op gate with a trailing comment", () => {
    const repo = makeRepo({ "verify.sh": "#!/bin/sh\nexit 0 # TODO\n" });
    chmodSync(join(repo, "verify.sh"), 0o755);
    expect(init(repo, "--dry-run").text).toMatch(/Blocked: .*placeholder/);
  });

  it("keeps instructions with conflict markers untouched", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "<<<<<<< HEAD\nFirst\n=======\nSecond\n>>>>>>> other\n" });
    expect(init(repo, "--dry-run").text).toMatch(/Blocked: .*conflict.*AGENTS\.md/i);
  });

  it("checks the lock even when given setup directions", () => {
    const repo = makeRepo({ ...packageFiles, "package-lock.json": "damaged" });
    expect(init(repo, "--dry-run", "--prepare", "Run npm ci.").text).toMatch(/Blocked: .*package-lock\.json/);
  });

  it("skips an unused version pin when given setup directions", () => {
    const repo = makeRepo({ ...packageFiles, "node-version.txt": "24.19.0\n" });
    symlinkSync("node-version.txt", join(repo, ".nvmrc"), "file");
    expect(preview(repo, "--prepare", "Use our dev container.").command).toBe("npm test");
  });

  it("leaves client links and ignored local rules alone", () => {
    const repo = makeRepo({ ...packageFiles, ".gitignore": "GEMINI.md\n", "AGENTS.md": "Existing notes\n" });
    symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"), "file");
    writeFiles(repo, { "GEMINI.md": "Private text\n" });
    const p = preview(repo);
    expect(p.notes.join(" ")).toContain("Keep CLAUDE.md");
    expect(p.notes.join(" ")).toContain("Keep GEMINI.md");
    expect(p.changes.map((c) => c.path)).toEqual(["verify.sh", "AGENTS.md", ".verify/checks.json", ".verify/.gitignore"]);
    expect(JSON.stringify(p)).not.toContain("Private text");
  });

  it("says when an existing rule would omit newly supplied preparation instructions", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Run ./verify.sh\n" });
    const result = preview(repo, "--prepare", "Use our dev container.");
    expect(result.notes.join(" ")).toMatch(/AGENTS\.md.*--prepare/);
    expect(result.changes.map((e) => e.path)).not.toContain("AGENTS.md");
  });

  it.each(["npm test || true", "npm test | tail -3", "npm test || exit 0",
    "(npm test || true)", "command npm test || true", "npm test || exit 0; exit 1",
    "sh -c 'npm test || true'", "env CI=1 /bin/bash -ec 'npm test | tail -3'",
    "bash -O extglob -c 'npm test || true'", "bash +O extglob -c 'npm test || true'",
    "npm test || sh -c 'true'",
    "bash -c -e \"sh -c 'npm test || true'\"",
    'case "$1" in a|b|c) npm test | tail -3 ;; esac'])("refuses to hide failures with %s", (cmd) => {
    const repo = makeRepo(packageFiles);
    expect(init(repo, "--dry-run", "--", cmd).code).toBe(1);
    writeFiles(repo, { "verify.sh": `#!/bin/sh\nset -eu\n${cmd}\n` });
    chmodSync(join(repo, "verify.sh"), 0o755);
    expect(init(repo, "--dry-run").code).toBe(1);
  });

  it("checks a shell command supplied as separate arguments before writing any files", () => {
    const repo = makeRepo(packageFiles);
    const blocked = init(repo, "--yes", "--", "sh", "-c", "npm test || true");
    expect(blocked.code).toBe(1);
    expect(blocked.text).toContain("hide a test failure");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(preview(repo, "--", "sh", "-c", "npm test").command).toContain("npm test");
    expect(preview(repo, "--", "bash", "-o", "pipefail", "-c", "npm test | tee output").command).toContain("pipefail");
    expect(preview(repo, "--", "sh", "verify-tests.sh", "-c", "true").command).toContain("verify-tests.sh");
  });

  it("still refuses a hidden failure when another line uses shell control flow", () => {
    const repo = makeRepo({ ...packageFiles, "verify.sh": "#!/bin/sh\nhere=$(pwd)\nnpm test || true\n" });
    chmodSync(join(repo, "verify.sh"), 0o755);
    expect(init(repo, "--dry-run").code).toBe(1);
  });

  it.each([
    ["set -euo pipefail\nsh -c 'echo starting'", 1],
    ["npm test\nsh -c 'echo done'", 1],
    ["npm test; sh -c 'echo done' && echo finished", 1],
    ["npm test && echo done; sh -c 'echo finished'", 1],
    ["set +e\nnpm test\nsh -c 'echo done'", 1],
    ["sh -c 'npm test; echo done'", 1],
    ["sh -ec 'npm test; echo done'", 0],
    ["set -eu\nnpm test\nsh -c 'echo done'", 0],
    ["npm test && sh -c 'echo done'", 0],
    ["npm test || exit 1; sh -c 'echo done'", 0],
    ["npm test || exit \"$?\"; sh -c 'echo done'", 0],
    ["npm test || exit $?; sh -c 'echo done'", 0],
    ["(npm test || exit \"$?\"); sh -c 'echo done'", 1],
    ["(\nnpm test || exit 1\n)\necho finished", 1],
    ["(set -e; npm test || exit 1); echo finished", 1],
    ["set -e\n(set +e; npm test; echo hi); echo finished", 1],
    ["set -e\n(set +e; echo starting); npm test; echo finished", 0],
    ["set -e\n(set +e; echo starting)\n(npm test)\necho done", 0],
    ["set -eo pipefail\n(set +o pipefail; echo starting); (npm test | cat); echo done", 0],
    ["set -e\n( (set +e; echo starting); (npm test); echo done )", 0],
    ["set -e\n(set +e; (echo starting); (npm test); echo done)", 1],
    ["set -e\n(set +e; echo starting); (set +e; npm test; echo done)", 1],
    ["set -e\n(set +e; echo starting)\n(npm test; echo done) && echo ok", 1],
    ["set -e\n(set +e; echo starting); ( (npm test; echo done); echo last ) && echo ok", 1],
    ["set -e\n(set +e; echo starting); (npm test; echo done) || exit 1", 1],
    ["set -e\n(set +e; echo starting); (npm test) && echo ok", 0],
    ["set -e\n(set +e; echo starting); (npm test) || exit 1", 0],
    ["set -e\n(npm test || exit 1; echo done) && echo ok", 0],
    ["(npm test || exit \"$?\"; echo done) && echo ok", 0],
    ["(npm test || exit 1; echo done); echo finished", 1],
    ["set -e\n(npm test || exit 1; echo done) && echo ok; echo finished", 1],
    ["(npm test || exit 1 & echo done)", 1],
    ["set -e\n(npm test || exit 1 & echo done)", 1],
    ["set -o pipefail\n(npm test || exit 1 | true; echo done)", 1],
    ["set -eo pipefail\n(npm test || exit 1 | true; echo done)", 0],
    ["set -o pipefail\n(npm test || exit 1) | cat", 0],
    ["set -eo pipefail\n(set +o pipefail; npm test | cat); echo finished", 1],
    ["set -eu\n(npm test || exit \"$?\"); echo finished", 0],
    ["set -eu\n(npm test || exit \"$?\") && echo ok; echo finished", 1],
    ["set -eu\n(npm test) || true", 1],
    ["npm test; echo ok || exit 1; echo finished", 1],
    ["(cd sub && npm test) && echo done", 0],
    ["(cd sub && npm test) || exit 1; echo done", 0],
    ["npm test && sh -c 'echo done' && echo finished", 0],
  ] as const)("checks the exit status before accepting shell logging in %s", (body, code) => {
    const repo = makeRepo({ ...packageFiles, "verify.sh": `#!/bin/bash\n${body}\n` });
    chmodSync(join(repo, "verify.sh"), 0o755);
    expect(init(repo, "--dry-run").code).toBe(code);
  });

  it("keeps literal pipes in test arguments and stop-on-error Bash pipelines", () => {
    const repo = makeRepo(packageFiles);
    expect(preview(repo, "--", "npm test -- --match='a|b'").command).toContain("a|b");
    writeFiles(repo, { "verify.sh": "#!/bin/bash\nset -euo pipefail\nnpm test | tail -3\n" });
    chmodSync(join(repo, "verify.sh"), 0o755);
    expect(preview(repo).command).toBe("./verify.sh");
  });

  it.each(["sh -c 'echo starting'", "count=$(git ls-files | wc -l)", 'case "$1" in a|b) echo ok ;; esac',
    'case "$1" in a|b|c) echo ok ;; esac', 'case "$1" in\na|b) echo ok ;;\nx|y) echo ok ;;\nesac',
    "git ls-files | grep -q .", "git ls-files | while read x; do echo $x; done",
    'command -v docker >/dev/null || echo "skipping"', "make test || (echo failed; exit 1)"])(
    "keeps an existing gate with shell control flow: %s", (line) => {
      const repo = makeRepo({ ...packageFiles, "verify.sh": `#!/bin/sh\nset -eu\n${line}\nnpm test\n` });
      chmodSync(join(repo, "verify.sh"), 0o755);
      const p = preview(repo);
      expect(p.command).toBe("./verify.sh");
      expect(p.changes.map((e) => e.path)).not.toContain("verify.sh");
    },
  );

  it("uses only the relevant setup in a mixed project and accepts large valid npm locks", () => {
    const repo = makeRepo(packageFiles);
    writeFiles(repo, { "package-lock.json": JSON.stringify({ lockfileVersion: 3, data: "x".repeat(16 * 1024 * 1024) }) });
    const python = preview(repo, "--", "pytest");
    expect(JSON.stringify(python)).not.toContain("npm ci");
    expect(preview(repo).command).toBe("npm test");
    writeFiles(repo, { "package-lock.json": "not valid JSON" });
    expect(preview(repo, "--", "pytest").command).toBe("pytest");
  });
});
