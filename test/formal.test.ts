import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { discoverConfigs, finalStates, parseExpectation, parseOutcome, runFormal, TLC_JAR_SHA256 } from "../src/core/formal.js";
import { loadRegistry, runAndRecord, upsertCheck } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(repo: string, args: string[], env: NodeJS.ProcessEnv = {}): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, "--repo", repo, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", ...env },
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe("formal TLC parsing and discovery", () => {
  it("parses expect headers, TLC outcomes, and final distinct state counts", () => {
    expect(TLC_JAR_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(parseExpectation("SPECIFICATION Spec\n")).toEqual({ kind: "pass" });
    expect(parseExpectation("\\* expect: violation NoLost\nSPECIFICATION Spec\n")).toEqual({ kind: "violation", name: "NoLost" });
    expect(parseExpectation("  \\* expect: violation NoLost\n")).toEqual({ kind: "violation", name: "NoLost" });
    expect(parseExpectation("\\* expect: deadlock\n")).toEqual({ kind: "deadlock" });
    expect(() => parseExpectation("\\* expect: violation\n")).toThrow(/Invalid TLC expect directive/);
    expect(() => parseExpectation("\\* expect: bogus\n")).toThrow(/Invalid TLC expect directive/);
    expect(parseOutcome("Model checking completed. No error has been found.\n")).toEqual({ kind: "pass" });
    expect(parseOutcome("Error: Invariant NoLost is violated.\n")).toEqual({ kind: "violation", name: "NoLost" });
    expect(parseOutcome("Error: Action property Moves is violated.\n")).toEqual({ kind: "violation", name: "Moves" });
    expect(parseOutcome("Error: Temporal properties were violated.\n")).toEqual({ kind: "violation", name: "temporal" });
    expect(parseOutcome("Error: Deadlock reached.\n")).toEqual({ kind: "deadlock" });
    expect(parseOutcome("***Parse Error***\n")).toEqual({ kind: "error" });
    expect(finalStates("10 distinct states found\n42,100 distinct states found\n")).toBe("42,100");
  });

  it("discovers sorted .cfg files and refuses paths outside the repo or symlinks", () => {
    const repo = makeRepo({
      "specs/b/B.cfg": "SPECIFICATION Spec\n",
      "specs/a/A.cfg": "SPECIFICATION Spec\n",
      "specs/a/A.bug.cfg": "\\* expect: violation Bad\n",
    });
    const found = discoverConfigs(repo, ["specs"]);
    expect(found.map((p) => p.slice(repo.length + 1).replace(/\\/g, "/"))).toEqual([
      "specs/a/A.bug.cfg",
      "specs/a/A.cfg",
      "specs/b/B.cfg",
    ]);

    const outside = tempDir("va-formal-outside-");
    writeFileSync(join(outside, "Out.cfg"), "SPECIFICATION Spec\n");
    expect(() => discoverConfigs(repo, [outside])).toThrow(/outside the repository/);
    expect(() => discoverConfigs(repo, ["specs/missing"])).toThrow(/does not exist/);

    if (process.platform !== "win32") {
      symlinkSync(join(outside, "Out.cfg"), join(repo, "specs", "link.cfg"));
      expect(() => discoverConfigs(repo, ["specs/link.cfg"])).toThrow(/outside the repository|symbolic link/);
    }
  });
});

describe.skipIf(process.platform === "win32")("va formal runner (fake java)", () => {
  function fakeJavaBin(scriptBody: string): { bin: string; jar: string } {
    const dir = tempDir("va-formal-java-");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const java = join(bin, "java");
    writeFileSync(java, `#!/bin/sh\nif [ "$1" = "-version" ]; then\n  echo 'openjdk version "21.0.2"' >&2\n  exit 0\nfi\n${scriptBody}\n`);
    chmodSync(java, 0o755);
    const jar = join(dir, "tla2tools.jar");
    writeFileSync(jar, "fake-jar");
    return { bin, jar };
  }

  it("passes when normal and seeded-bug configs match their expect headers, and fails when a seeded bug passes", async () => {
    const repo = makeRepo({
      "specs/Lock.tla": "---- MODULE Lock ----\n====\n",
      "specs/Lock.cfg": "SPECIFICATION Spec\n",
      "specs/Lock.broken.cfg": "\\* expect: violation MutualExclusion\nSPECIFICATION Spec\n",
      "specs/Lock.missed.cfg": "\\* expect: violation MutualExclusion\nSPECIFICATION Spec\n",
    });
    const { bin, jar } = fakeJavaBin(`
for a in "$@"; do
  if [ "$prev" = "-config" ]; then cfg="$a"; fi
  prev="$a"
done
case "$cfg" in
  Lock.cfg)
    echo "120 distinct states found"
    echo "Model checking completed. No error has been found."
    exit 0
    ;;
  Lock.broken.cfg)
    echo "42 distinct states found"
    echo "Error: Invariant MutualExclusion is violated."
    exit 12
    ;;
  Lock.missed.cfg)
    echo "120 distinct states found"
    echo "Model checking completed. No error has been found."
    exit 0
    ;;
esac
`);
    const env = { PATH: `${bin}:${process.env.PATH}`, VA_TLA2TOOLS_JAR: jar };
    // Two matching configs pass.
    const ok = va(repo, ["formal", "specs/Lock.cfg", "specs/Lock.broken.cfg", "--runner", "java", "--json"], env);
    expect(ok.code, ok.err).toBe(0);
    const parsedOk = JSON.parse(ok.out);
    expect(parsedOk.passed).toBe(true);
    expect(parsedOk.okCount).toBe(2);
    const byCfg = Object.fromEntries(parsedOk.results.map((r: { config: string }) => [r.config, r]));
    expect(byCfg["specs/Lock.cfg"].states).toBe("120");
    expect(byCfg["specs/Lock.broken.cfg"].states).toBe("42");
    expect(byCfg["specs/Lock.broken.cfg"].actual).toEqual({ kind: "violation", name: "MutualExclusion" });

    // A seeded-bug config that unexpectedly passes fails va formal.
    const bad = va(repo, ["formal", "specs", "--runner", "java", "--json"], env);
    expect(bad.code).toBe(1);
    const parsedBad = JSON.parse(bad.out);
    expect(parsedBad.passed).toBe(false);
    expect(parsedBad.failedCount).toBe(1);
    expect(parsedBad.results.find((r: { config: string }) => r.config === "specs/Lock.missed.cfg").ok).toBe(false);
  });

  it("refuses flag-like config filenames and never runs a repo-planted java binary", async () => {
    const marks = tempDir("va-formal-marks-");
    const repo = makeRepo({
      "specs/-bad.cfg": "SPECIFICATION Spec\n",
      "specs/Good.tla": "---- MODULE Good ----\n====\n",
      "specs/Good.cfg": "SPECIFICATION Spec\n",
    });
    const trapDir = join(repo, "tools");
    mkdirSync(trapDir, { recursive: true });
    const trapJava = join(trapDir, "java");
    writeFileSync(trapJava, `#!/bin/sh\ntouch "${join(marks, "java-ran")}"\necho 'openjdk version "21.0.2"' >&2\nexit 0\n`);
    chmodSync(trapJava, 0o755);

    const { bin, jar } = fakeJavaBin('echo "Model checking completed. No error has been found."\nexit 0');
    const badName = va(repo, ["formal", "specs/-bad.cfg", "--runner", "java"], { PATH: `${bin}:${process.env.PATH}`, VA_TLA2TOOLS_JAR: jar });
    expect(badName.code).not.toBe(0);
    expect(badName.err).toMatch(/Invalid TLC config name/);

    const ok = va(repo, ["formal", "specs/Good.cfg", "--runner", "java"], { PATH: `${trapDir}:${bin}:${process.env.PATH}`, VA_TLA2TOOLS_JAR: jar });
    expect(ok.code, ok.err).toBe(0);
    expect(readdirSync(marks)).toEqual([]);
  });

  it("fails clearly with --no-download when no verified jar exists, ignoring unverified home jars", async () => {
    const repo = makeRepo({
      "specs/Good.tla": "---- MODULE Good ----\n====\n",
      "specs/Good.cfg": "SPECIFICATION Spec\n",
    });
    const { bin } = fakeJavaBin("exit 0");
    const emptyHome = tempDir("va-formal-home-");
    // An outdated or tampered jar in home must not bypass SHA-256 verification.
    writeFileSync(join(emptyHome, "tla2tools.jar"), "outdated-jar");
    const prevPath = process.env.PATH;
    const prevVaJar = process.env.VA_TLA2TOOLS_JAR;
    const prevTlaJar = process.env.TLA2TOOLS_JAR;
    process.env.PATH = `${bin}:${prevPath}`;
    delete process.env.VA_TLA2TOOLS_JAR;
    delete process.env.TLA2TOOLS_JAR;
    try {
      await expect(runFormal(repo, { targets: ["specs"], runner: "java", download: false, home: emptyHome })).rejects.toThrow(/--no-download/);
    } finally {
      process.env.PATH = prevPath;
      if (prevVaJar !== undefined) process.env.VA_TLA2TOOLS_JAR = prevVaJar;
      if (prevTlaJar !== undefined) process.env.TLA2TOOLS_JAR = prevTlaJar;
    }
  });

  it("rejects passing models that exit nonzero or die by signal", () => {
    const repo = makeRepo({
      "specs/Good.tla": "---- MODULE Good ----\n====\n",
      "specs/Good.cfg": "SPECIFICATION Spec\n",
    });
    const nonZero = fakeJavaBin('echo "Model checking completed. No error has been found."\nexit 1');
    const r1 = va(repo, ["formal", "specs/Good.cfg", "--runner", "java", "--json"], { PATH: `${nonZero.bin}:${process.env.PATH}`, VA_TLA2TOOLS_JAR: nonZero.jar });
    expect(r1.code).toBe(1);
    const parsed1 = JSON.parse(r1.out);
    expect(parsed1.passed).toBe(false);
    expect(parsed1.results[0].tail).toContain("Unexpected exit code 1");

    const signaled = fakeJavaBin('echo "Model checking completed. No error has been found."\nkill -TERM $$');
    const r2 = va(repo, ["formal", "specs/Good.cfg", "--runner", "java", "--json"], { PATH: `${signaled.bin}:${process.env.PATH}`, VA_TLA2TOOLS_JAR: signaled.jar });
    expect(r2.code).toBe(1);
    const parsed2 = JSON.parse(r2.out);
    expect(parsed2.passed).toBe(false);
    expect(parsed2.results[0].tail).toContain("killed by SIGTERM");
  });

  it("va doctor flags an unverified local tla2tools.jar as not ok, matching va formal", () => {
    const home = tempDir("va-formal-doc-");
    mkdirSync(join(home, ".cache", "verifyanything"), { recursive: true });
    const badJar = join(home, ".cache", "verifyanything", "tla2tools.jar");
    writeFileSync(badJar, "outdated-jar");
    const repo = makeRepo({ "README.md": "hi\n" });
    const r = va(repo, ["doctor", "--home", home, "--json"], { VA_TLA2TOOLS_JAR: "", TLA2TOOLS_JAR: "" });
    expect(r.code, r.err).toBe(0);
    const tla = (JSON.parse(r.out) as { probes: { id: string; ok: boolean; detail: string; remedy?: string }[] }).probes.find((p) => p.id === "tla2tools")!;
    expect(tla.ok).toBe(false);
    expect(tla.detail).toBe(badJar);
    expect(tla.remedy).toContain("SHA-256");

    // Missing env override must be reported as invalid rather than promising an auto-download.
    const missingEnv = join(home, "missing.jar");
    const r2 = va(repo, ["doctor", "--home", home, "--json"], { VA_TLA2TOOLS_JAR: missingEnv, TLA2TOOLS_JAR: "" });
    expect(r2.code, r2.err).toBe(0);
    const tla2 = (JSON.parse(r2.out) as { probes: { id: string; ok: boolean; detail: string; remedy?: string }[] }).probes.find((p) => p.id === "tla2tools")!;
    expect(tla2.ok).toBe(false);
    expect(tla2.detail).toContain(missingEnv);
    expect(tla2.remedy).toMatch(/Fix the path or unset it/);
  });
});

describe("formal check bounds metadata", () => {
  it("stores, clears, displays, and reports bounds next to check results", async () => {
    const repo = makeRepo({ "src/lock.ts": "export const x = 1;\n" });
    upsertCheck(repo, {
      id: "lock-tla",
      lane: "formal",
      command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
      covers: ["src/lock.ts"],
      bounds: "2 workers, 3 retries",
    });
    expect(loadRegistry(repo).checks[0]!.bounds).toBe("2 workers, 3 retries");

    // Updating another field preserves bounds; empty string clears it.
    upsertCheck(repo, {
      id: "lock-tla",
      lane: "formal",
      command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
      proves: "mutual exclusion",
    });
    expect(loadRegistry(repo).checks[0]!.bounds).toBe("2 workers, 3 retries");

    const entry = await runAndRecord(repo, { checkId: "lock-tla" });
    expect(entry.bounds).toBe("2 workers, 3 retries");
    const report = buildReport(repo);
    expect(report.markdown).toContain("pass (bounds: 2 workers, 3 retries)");

    // CLI checks list shows bounds and --bounds "" clears it.
    const listed = va(repo, ["checks"]);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toContain("bounds: 2 workers, 3 retries");

    const cleared = va(repo, ["checks", "add", "lock-tla", "--lane", "formal", "--bounds", "", "--", `${process.execPath} -e "process.exit(0)"`]);
    expect(cleared.code, cleared.err).toBe(0);
    expect(loadRegistry(repo).checks[0]!.bounds).toBeUndefined();
  });

  it("rejects non-string bounds in checks.json", () => {
    const repo = makeRepo({
      ".verify/checks.json": JSON.stringify({
        version: 1,
        checks: [{ id: "bad", lane: "formal", command: "true", covers: [], bounds: 42 }],
      }),
    });
    expect(() => loadRegistry(repo)).toThrow(/"bounds": 42, which is not text/);
  });
});
