// va doctor runs nothing from the repo it checks, so it takes the repo's folders off PATH. It must still
// find the tools the person installed: in /usr/bin when it runs from /, in ~/.local/bin, ~/.cargo/bin, or
// sdkman when it runs from the home folder, and Hypothesis in the repo's own virtualenv, read from its
// metadata, since running that virtualenv's Python would run the repo's .pth files.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
type Probe = { id: string; ok: boolean; detail: string; remedy?: string };

/** Runs va doctor from `cwd`, with `home` as HOME, and returns its probes by id. */
function doctor(cwd: string, home: string, args: string[], env: NodeJS.ProcessEnv = {}): Record<string, Probe> {
  const stand = tempDir("va-doctor-stand-in-");
  const r = spawnSync(process.execPath, [CLI, "doctor", ...args, "--home", stand, "--json"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(stand, ".claude"), CODEX_HOME: join(stand, ".codex"), ...env },
  });
  expect(r.status, r.stderr).toBe(0);
  return Object.fromEntries((JSON.parse(r.stdout) as { probes: Probe[] }).probes.map((p) => [p.id, p]));
}

/** A program that prints `out` to stderr, as java -version does, and leaves a mark in `marks` if given. */
function program(file: string, out: string, marks?: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${marks ? `touch "${join(marks, "ran")}"\n` : ""}echo '${out}' >&2\n`);
  chmodSync(file, 0o755);
}

describe.skipIf(process.platform === "win32")("va doctor finds installed tools from any folder", () => {
  it("finds git from /, as from the repo", () => {
    const repo = makeRepo({ "README.md": "x\n" });
    const home = tempDir("va-doctor-home-");
    expect(doctor("/", home, [repo]).git!.ok).toBe(true);
    expect(doctor(repo, home, []).git!.ok).toBe(true);
  });

  it("finds a tool in a folder under the home folder when it runs from the home folder", () => {
    const home = tempDir("va-doctor-home-");
    const bin = join(home, ".sdkman", "candidates", "java", "current", "bin");
    program(join(bin, "java"), 'openjdk version "21.0.2" 2024-01-16');
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const repo = makeRepo({ "README.md": "x\n" });
    // From the home folder, which is not a repo, doctor checks the home folder itself.
    expect(doctor(home, home, [], env).java).toMatchObject({ ok: true, detail: 'openjdk version "21.0.2" 2024-01-16' });
    expect(doctor(home, home, [repo], env).java).toMatchObject({ ok: true, detail: 'openjdk version "21.0.2" 2024-01-16' });
  });

  it("still runs no program from the repo the current folder is in when it checks another repo", () => {
    const marks = tempDir("va-marks-");
    const here = makeRepo({ "README.md": "x\n" });
    program(join(here, "tools", "java"), 'openjdk version "99"', marks);
    const other = makeRepo({ "README.md": "x\n" });
    const probes = doctor(here, tempDir("va-doctor-home-"), [other], { PATH: `${join(here, "tools")}:${process.env.PATH}` });
    expect(readdirSync(marks)).toEqual([]);
    expect(probes.java!.detail).not.toContain("99");
  });
});

describe.skipIf(process.platform === "win32")("Hypothesis in the repo's virtualenv", () => {
  /** A repo with a .venv whose python3 leaves a mark if anything runs it, as a .pth file in it would. */
  function pythonRepo(marks: string, hypothesis?: string): { repo: string; venv: string } {
    const repo = makeRepo({ "pyproject.toml": '[project]\nname = "x"\nversion = "0"\n' });
    const venv = join(repo, ".venv");
    for (const name of ["python3", "python"]) program(join(venv, "bin", name), "", marks);
    const site = join(venv, "lib", "python3.12", "site-packages");
    mkdirSync(site, { recursive: true });
    if (hypothesis) {
      mkdirSync(join(site, `hypothesis-${hypothesis}.dist-info`));
      writeFileSync(join(site, `hypothesis-${hypothesis}.dist-info`, "METADATA"), `Metadata-Version: 2.1\nName: hypothesis\nVersion: ${hypothesis}\n`);
    }
    return { repo, venv };
  }
  // An activated virtualenv, as uv, poetry in-project, and python -m venv set it up.
  const activated = (venv: string) => ({ PATH: `${join(venv, "bin")}:${process.env.PATH}`, VIRTUAL_ENV: venv });

  it("reads Hypothesis's version from the virtualenv's metadata, and never runs its Python", () => {
    const marks = tempDir("va-marks-");
    const { repo, venv } = pythonRepo(marks, "6.100.0");
    const hyp = doctor(repo, tempDir("va-doctor-home-"), [], activated(venv)).hypothesis!;
    expect(hyp).toMatchObject({ ok: true });
    expect(hyp.detail).toContain("hypothesis 6.100.0");
    expect(hyp.detail).toContain(venv);
    expect(readdirSync(marks)).toEqual([]);
  });

  it("finds it in the repo's .venv when the virtualenv is not activated", () => {
    const marks = tempDir("va-marks-");
    const { repo } = pythonRepo(marks, "6.99.1");
    expect(doctor(repo, tempDir("va-doctor-home-"), []).hypothesis).toMatchObject({ ok: true, detail: expect.stringContaining("hypothesis 6.99.1") });
    expect(readdirSync(marks)).toEqual([]);
  });

  it("says to install it into the repo's virtualenv when it is not there", () => {
    const marks = tempDir("va-marks-");
    const { repo, venv } = pythonRepo(marks);
    const hyp = doctor(repo, tempDir("va-doctor-home-"), [], activated(venv)).hypothesis!;
    expect(hyp.ok).toBe(false);
    expect(hyp.detail).toContain(`not installed in ${venv}`);
    expect(hyp.remedy).toBe(`${join(venv, "bin", "python")} -m pip install hypothesis`);
    expect(readdirSync(marks)).toEqual([]);
  });
});
