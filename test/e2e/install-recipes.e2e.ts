// The "Installed the way users get it" recipes in the skill's e2e reference, run as the skill prints them
// against small packages. Each must pass on a package users can install and run, fail on one that leaves
// out what its command needs, and leave the checkout as it was.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const E2E = readFileSync(join(import.meta.dirname, "..", "..", "skill", "verify-anything", "references", "e2e.md"), "utf8");
const section = E2E.slice(E2E.indexOf("### Installed the way users get it"), E2E.indexOf("### Restart and persistence"));

/** The one bash block in the section that holds `needle`. */
function recipe(needle: string): string {
  const blocks = [...section.matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((m) => m[1] ?? "").filter((b) => b.includes(needle));
  expect(blocks, `bash blocks holding ${needle}`).toHaveLength(1);
  return blocks[0] ?? "";
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** npm, run by vitest under npm, passes npm_config_* settings down. A user's shell has none of them. */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));

const sh = (cwd: string, cmd: string, args: string[]) => spawnSync(cmd, args, { cwd, env, encoding: "utf8" });

/** A git repo holding `files`, with tests/installed.sh set to `script`, all committed. */
function repo(files: Record<string, string>, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "va-installed-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ ...files, "tests/installed.sh": script })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  chmodSync(join(dir, "tests/installed.sh"), 0o755);
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]]) {
    const r = sh(dir, "git", args);
    expect(r.status, r.stderr).toBe(0);
  }
  return dir;
}

function run(dir: string): { status: number | null; out: string; status_after: string } {
  const r = sh(dir, "bash", ["tests/installed.sh"]);
  const after = sh(dir, "git", ["status", "--porcelain", "--ignored"]).stdout;
  return { status: r.status, out: `${r.stdout}${r.stderr}`, status_after: after };
}

const has = (cmd: string, args: string[]): boolean => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;

describe.skipIf(process.platform === "win32")("the npm recipe", () => {
  const files = (list: string[]) => ({
    "package.json": JSON.stringify({ name: "mytool", version: "1.0.0", type: "module", bin: { mytool: "bin/mytool.js" }, files: list, scripts: { prepack: "echo packing mytool" } }),
    "bin/mytool.js": '#!/usr/bin/env node\nimport { version } from "../src/version.js";\nconsole.log(version);\n',
    "src/version.js": 'export const version = "mytool 1.0.0";\n',
  });

  it("passes on a package that holds what its command imports, and leaves the checkout as it was", () => {
    const r = run(repo(files(["bin/", "src/"]), recipe("npm pack")));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("mytool 1.0.0");
    expect(r.status_after).toBe("");
  });

  it("fails on a package whose files list leaves out a folder the command imports", () => {
    const dir = repo(files(["bin/"]), recipe("npm pack"));
    // From the checkout the command still works, which is why tests run there miss this.
    expect(sh(dir, "node", ["bin/mytool.js"]).stdout).toContain("mytool 1.0.0");
    const r = run(dir);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
  });
});

describe.skipIf(process.platform === "win32")("the copy of the files git would commit", () => {
  it("holds tracked and new files, and leaves out ignored and deleted ones", () => {
    const go = recipe("go install -mod=mod");
    const copy = go.slice(go.indexOf('mkdir "$tmp/src"'), go.indexOf('"$tmp/src"\n', go.indexOf("tar -xf")) + '"$tmp/src"\n'.length);
    expect(copy).toContain("git ls-files");
    const dir = repo({ ".gitignore": "secret.txt\n", "pkg/a.py": "a\n", "pkg/b c.py": "b\n", "gone.py": "gone\n" }, "");
    unlinkSync(join(dir, "gone.py"));
    writeFileSync(join(dir, "new.py"), "new\n");
    writeFileSync(join(dir, "secret.txt"), "only on this machine\n");
    const out = join(dir, "..", `${dir.split("/").pop()}-copy`);
    dirs.push(out);
    mkdirSync(out);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nrepo="$1"; tmp="$2"\n${copy}find "$tmp/src" -type f | sed "s|^$tmp/src/||" | sort`, "copy", dir, out], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual([".gitignore", "new.py", "pkg/a.py", "pkg/b c.py", "tests/installed.sh"]);
  });
});

const python = has("python3", ["-c", "import ensurepip"]) || has("uv", ["--version"]);

describe.skipIf(process.platform === "win32" || !python)("the pip recipe (needs python3 with ensurepip, or uv, and setuptools and setuptools-scm from the network or a cache)", () => {
  const files = {
    "pyproject.toml": '[project]\nname = "mytool"\nversion = "1.0.0"\n\n[project.scripts]\nmytool = "mytool.cli:main"\n',
    "mytool/__init__.py": "",
    "mytool/cli.py": 'def main():\n    print("usage: mytool FILE")\n',
  };

  it("passes on a package that installs and runs, and leaves the checkout as it was", () => {
    const r = run(repo(files, recipe("python3 -m venv")));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("usage: mytool FILE");
    expect(r.status_after).toBe("");
  });

  it("builds a package whose version comes from a git tag (setuptools-scm) with that version", () => {
    const scm = {
      ...files,
      "pyproject.toml":
        '[build-system]\nrequires = ["setuptools>=64", "setuptools-scm>=8"]\nbuild-backend = "setuptools.build_meta"\n\n[project]\nname = "mytool"\ndynamic = ["version"]\n\n[project.scripts]\nmytool = "mytool.cli:main"\n\n[tool.setuptools_scm]\n',
      "mytool/cli.py": 'from importlib.metadata import version\n\ndef main():\n    print("mytool", version("mytool"))\n',
    };
    const dir = repo(scm, recipe("python3 -m venv"));
    expect(sh(dir, "git", ["tag", "v1.2.3"]).status).toBe(0);
    const r = run(dir);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("mytool 1.2.3");
    expect(r.status_after).toBe("");
  });

  it("fails when a new top-level folder breaks setuptools' discovery in a flat layout", () => {
    const r = run(repo({ ...files, "checks/cli.py": "print('a check')\n" }, recipe("python3 -m venv")));
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/Multiple top-level packages discovered in a flat-layout/);
  });
});

describe.skipIf(process.platform === "win32" || !has("go", ["version"]))("the go install recipe (needs go)", () => {
  const files = (mod: string) => ({
    "go.mod": `module example.com/mytool\n\ngo 1.21\n${mod}`,
    "cmd/mytool/main.go": 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("mytool 1.0.0") }\n',
  });

  it("passes on a module go install can build", () => {
    const r = run(repo(files(""), recipe("go install -mod=mod")));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("mytool 1.0.0");
  });

  it("fails on a go.mod with a replace directive", () => {
    const r = run(repo(files("\nreplace example.com/other => ../other\n"), recipe("go install -mod=mod")));
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("replace or exclude directives");
  });

  it("does not build from a vendor folder, which go install <module>@<version> never reads", () => {
    // The dependency exists only in vendor/. With the module proxy off, a build that ignores vendor/ cannot find it.
    const dir = repo(
      {
        "go.mod": "module example.com/mytool\n\ngo 1.21\n\nrequire example.com/dep v1.0.0\n",
        "cmd/mytool/main.go": 'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/dep"\n)\n\nfunc main() { fmt.Println(dep.Name) }\n',
        "vendor/modules.txt": "# example.com/dep v1.0.0\n## explicit\nexample.com/dep\n",
        "vendor/example.com/dep/dep.go": 'package dep\n\nconst Name = "mytool 1.0.0"\n',
      },
      recipe("go install -mod=mod"),
    );
    const r = spawnSync("bash", ["tests/installed.sh"], { cwd: dir, env: { ...env, GOPROXY: "off", GOFLAGS: "" }, encoding: "utf8" });
    expect(r.status, `${r.stdout}${r.stderr}`).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/example\.com\/dep/);
  });
});
