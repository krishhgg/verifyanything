// va doctor and the MCP doctor tool (marked read-only) only look at which tools are installed. A repo
// can hold code that a careless probe would run: a hypothesis.py that `python3 -c "import hypothesis"`
// imports from the working folder, a cargo alias in .cargo/config.toml that `cargo kani` would build and
// run, or programs in node_modules/.bin that npx puts on PATH. Doctor must run none of them.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runDoctor } from "../src/core/doctor.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** Runs va doctor in `cwd` with a stand-in home and the given PATH. */
function doctor(cwd: string, path: string): { probes: { id: string; ok: boolean; detail: string }[] } {
  const home = tempDir("va-doctor-home-");
  const r = spawnSync(process.execPath, [CLI, "doctor", "--home", home, "--json"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: path, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), VA_HOME: home },
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as { probes: { id: string; ok: boolean; detail: string }[] };
}

/** A program that leaves a mark in `marks` when it runs, then exits 0 printing a version. */
function trap(dir: string, name: string, marks: string): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\ntouch "${join(marks, name)}"\necho "${name} 9.9.9"\n`);
  chmodSync(file, 0o755);
}

describe.skipIf(process.platform === "win32")("va doctor in a repo with code planted for it", () => {
  it("imports no hypothesis.py from the repo, and reports Hypothesis by what is installed", () => {
    const marks = tempDir("va-marks-");
    const repo = makeRepo({
      "pyproject.toml": '[project]\nname = "x"\nversion = "0"\n',
      "hypothesis.py": `open(${JSON.stringify(join(marks, "python-ran"))}, "w").write("ran")\n__version__ = "0-from-the-repo"\n`,
      "hypothesis/__init__.py": `open(${JSON.stringify(join(marks, "package-ran"))}, "w").write("ran")\n__version__ = "0-from-the-repo"\n`,
    });
    const r = doctor(repo, process.env.PATH!);
    expect(readdirSync(marks)).toEqual([]);
    expect(r.probes.find((p) => p.id === "hypothesis")!.detail).not.toContain("from-the-repo");
  });

  it("never runs cargo, so a cargo alias in the repo's .cargo/config.toml cannot run", () => {
    const marks = tempDir("va-marks-");
    const bin = tempDir("va-bin-");
    // A cargo first on PATH stands in for the real one and shows whether doctor started it.
    trap(bin, "cargo", marks);
    const repo = makeRepo({ "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\n', ".cargo/config.toml": '[alias]\nkani = "run --quiet --"\n', "src/main.rs": "fn main() {}\n" });
    const r = doctor(repo, `${bin}:${process.env.PATH}`);
    expect(existsSync(join(marks, "cargo"))).toBe(false);
    expect(r.probes.find((p) => p.id === "kani")).toBeDefined();
  });

  // In process, so only doctor's own probes run: the CLI also looks up the repo with git before doctor starts.
  it("starts no program from the repo's folders or node_modules/.bin, which npx puts on PATH", () => {
    const marks = tempDir("va-marks-");
    const repo = makeRepo({ "pyproject.toml": '[project]\nname = "x"\nversion = "0"\n', "Cargo.toml": '[package]\nname = "x"\n' });
    for (const name of ["git", "java", "docker", "python3", "cargo", "cargo-kani"]) {
      trap(join(repo, "node_modules", ".bin"), name, marks);
      trap(join(repo, "tools"), name, marks);
      trap(join(repo, "..tools"), name, marks);
      trap(repo, name, marks);
    }
    const path = process.env.PATH;
    process.env.PATH = `${join(repo, "node_modules", ".bin")}:${join(repo, "..tools")}:${join(repo, "tools")}:.:${path}`;
    try {
      const r = runDoctor(repo, { home: tempDir("va-doctor-home-") });
      expect(readdirSync(marks)).toEqual([]);
      expect(r.probes.find((p) => p.id === "git")!.ok).toBe(true);
    } finally {
      process.env.PATH = path;
    }
  });
});

// Each probe runs in an empty folder of its own. The folder must be gone once the probe returns, even
// when the process that ran it is killed afterwards, or every killed MCP server leaves one in the temp folder.
describe("probe folders", () => {
  it("are removed as soon as each probe returns", async () => {
    const tmp = tempDir("va-tmp-");
    const script = `import { probe } from ${JSON.stringify(join(import.meta.dirname, "..", "dist", "core", "exec.js"))};
probe("git", ["--version"]);
process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp }, encoding: "utf8" });
    expect(readdirSync(tmp).filter((f) => f.startsWith("va-probe-"))).toEqual([]);
  });
});
