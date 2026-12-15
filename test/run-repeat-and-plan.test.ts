// Flake measurement (`va run --repeat <n>`, `run_check({ repeat })`) and smarter `va plan`
// (stateful property testing, language-specific mutation tools, and Verus for Rust).
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_REPEAT, runAndRecord, upsertCheck } from "../src/core/checks.js";
import { CommandCancelled, withCancel } from "../src/core/exec.js";
import { currentRun, readEntries, showsBug } from "../src/core/evidence.js";
import { planVerification } from "../src/core/plan.js";
import { buildReport } from "../src/core/report.js";
import { surveyRepo } from "../src/core/survey.js";
import { formatCheckEntry, formatPlan } from "../src/format.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

describe("va run --repeat <n> (flake measurement)", () => {
  it("records passing repeated runs and keeps single runs unchanged", async () => {
    const repo = makeRepo({ "ok.js": "console.log('ok');\n" });
    const single = await runAndRecord(repo, { command: "node ok.js", name: "single", repeat: 1 });
    expect(single.result.passed).toBe(true);
    expect(single.repeat).toBeUndefined();
    expect(single.passes).toBeUndefined();
    expect(single.flaky).toBeUndefined();

    const rep = await runAndRecord(repo, { command: "node ok.js", name: "steady", repeat: 3 });
    expect(rep.result.passed).toBe(true);
    expect(rep.repeat).toBe(3);
    expect(rep.passes).toBe(3);
    expect(rep.flaky).toBeUndefined();
    expect(formatCheckEntry(rep, currentRun(repo).runId)).toContain("steady (passed 3 of 3)");

    const md = buildReport(repo).markdown;
    expect(md).toContain("| steady: `node ok.js` | pass (3 of 3) |");
  });

  it("flags flaky checks, captures the first failing output, and fails the CLI gate", async () => {
    const repo = makeRepo({
      "flaky.js": [
        "const fs = require('fs');",
        "const n = fs.existsSync('.count') ? Number(fs.readFileSync('.count', 'utf8')) + 1 : 1;",
        "fs.writeFileSync('.count', String(n));",
        "if (n === 2) { console.error('boom on attempt 2'); process.exit(1); }",
        "console.log('ok on attempt ' + n);",
        "",
      ].join("\n"),
    });
    const r = spawnSync(process.execPath, [CLI, "run", "--name", "flaky-check", "--repeat", "3", "--", "node", "flaky.js"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("flaky flaky-check (passed 2 of 3)");
    expect(r.stdout).toContain("boom on attempt 2");

    const entries = readEntries(currentRun(repo));
    const entry = entries[0]!;
    expect(entry.type).toBe("check");
    if (entry.type === "check") {
      expect(entry.repeat).toBe(3);
      expect(entry.passes).toBe(2);
      expect(entry.flaky).toBe(true);
      expect(entry.result.passed).toBe(false);
      expect(entry.result.tail).toContain("boom on attempt 2");
    }

    const md = buildReport(repo).markdown;
    expect(md).toContain("**flaky** (passed 2 of 3; **FAIL** (exit 1))");
  });

  it("distinguishes consistent failure (0 of N passed) from flakiness", async () => {
    const repo = makeRepo({ "fail.js": "console.error('always fails'); process.exit(2);\n" });
    const e = await runAndRecord(repo, { command: "node fail.js", name: "broken", repeat: 3 });
    expect(e.repeat).toBe(3);
    expect(e.passes).toBe(0);
    expect(e.flaky).toBeUndefined();
    expect(e.result.passed).toBe(false);
    expect(e.result.exitCode).toBe(2);
    expect(formatCheckEntry(e, currentRun(repo).runId)).toContain("(passed 0 of 3)");
    expect(buildReport(repo).markdown).toContain("**FAIL** (exit 2) (0 of 3 passed)");
  });

  it("handles repro checks across consistent reproduction, flaky reproduction, mixed crash, and fixed bug", async () => {
    const repo = makeRepo({
      "repro-steady.js": "console.error('bug triggered'); process.exit(1);\n",
      "repro-flaky.js": [
        "const fs = require('fs');",
        "const n = fs.existsSync('.rf') ? Number(fs.readFileSync('.rf', 'utf8')) + 1 : 1;",
        "fs.writeFileSync('.rf', String(n));",
        "if (n === 2) { console.log('unexpected pass'); process.exit(0); }",
        "console.error('bug triggered'); process.exit(1);",
        "",
      ].join("\n"),
      "repro-mixed-crash.js": [
        "const fs = require('fs');",
        "const n = fs.existsSync('.rm') ? Number(fs.readFileSync('.rm', 'utf8')) + 1 : 1;",
        "fs.writeFileSync('.rm', String(n));",
        "if (n === 2) { console.error('unrelated error'); process.exit(1); }",
        "console.error('EXPECTED_BUG'); process.exit(1);",
        "",
      ].join("\n"),
      "repro-fixed.js": "console.log('fixed');\n",
    });
    upsertCheck(repo, { id: "r-steady", lane: "unit", command: "node repro-steady.js", covers: ["repro-steady.js"], reproduces: "steady bug" });
    upsertCheck(repo, { id: "r-flaky", lane: "unit", command: "node repro-flaky.js", covers: ["repro-flaky.js"], reproduces: "flaky bug" });
    upsertCheck(repo, { id: "r-mixed", lane: "unit", command: "node repro-mixed-crash.js", covers: ["repro-mixed-crash.js"], reproduces: "mixed bug", expect: "EXPECTED_BUG" });
    upsertCheck(repo, { id: "r-fixed", lane: "unit", command: "node repro-fixed.js", covers: ["repro-fixed.js"], reproduces: "fixed bug" });

    // 1. Consistent reproduction passes the gate (CLI exit 0) and appears in Reproduced bugs.
    const steadyCli = spawnSync(process.execPath, [CLI, "run", "--check", "r-steady", "--repeat", "3"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(steadyCli.status, steadyCli.stderr).toBe(0);
    expect(steadyCli.stdout).toContain("reproduces r-steady (3 of 3): steady bug");

    // 2. Flaky repro check fails the gate (CLI exit 1) and is NOT listed as a cleanly reproduced bug.
    const flakyCli = spawnSync(process.execPath, [CLI, "run", "--check", "r-flaky", "--repeat", "3"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(flakyCli.status).toBe(1);
    expect(flakyCli.stdout).toContain("flaky r-flaky (reproduced 2 of 3, passed 1 of 3)");

    // 3. Repro check mixing expected bug and missed-expect failure is flaky with notReproduced.
    const mixed = await runAndRecord(repo, { checkId: "r-mixed", repeat: 3 });
    expect(mixed.flaky).toBe(true);
    expect(mixed.reproduced).toBe(2);
    expect(mixed.passes).toBe(0);
    expect(mixed.notReproduced).toContain("EXPECTED_BUG");
    expect(showsBug(mixed)).toBe(false);

    // 4. Repro check passing every run indicates the bug looks fixed (not flaky, still fails gate).
    const fixed = await runAndRecord(repo, { checkId: "r-fixed", repeat: 3 });
    expect(fixed.flaky).toBeUndefined();
    expect(fixed.passes).toBe(3);
    expect(fixed.reproduced).toBe(0);
    expect(showsBug(fixed)).toBe(false);

    const md = buildReport(repo).markdown;
    expect(md).toContain("reproduces the bug (3 of 3)");
    expect(md).toContain("**flaky** (reproduced 2 of 3, passed 1 of 3)");
    expect(md).toContain("pass (3 of 3), **the bug looks fixed**");
    const reproSection = (md.split("### Reproduced bugs")[1] ?? "").split("### ")[0] ?? "";
    expect(reproSection).toContain("`r-steady`");
    expect(reproSection).not.toContain("`r-flaky`");
    expect(reproSection).not.toContain("`r-mixed`");

    // 5. Clearing reproduces on a previously flaky repro check (whose retained run passed) must never print `FAIL (exit 0)` (S4).
    upsertCheck(repo, { id: "r-flaky", lane: "unit", command: "node repro-flaky.js", covers: ["repro-flaky.js"], reproduces: "" });
    const convertedMd = buildReport(repo).markdown;
    expect(convertedMd).toContain("| r-flaky: `node repro-flaky.js` | **flaky** (passed 1 of 3) |");
    expect(convertedMd).not.toContain("exit 0");
  });

  it("validates repeat bounds, supports cancellation, and exposes repeat over MCP run_check", async () => {
    const repo = makeRepo({
      "slow.js": [
        "const fs = require('fs');",
        "fs.writeFileSync(process.env.MARKER, '1');",
        "setTimeout(() => console.log('done'), 30000);",
        "",
      ].join("\n"),
      "flip.js": [
        "const fs = require('fs');",
        "const n = fs.existsSync('.m') ? Number(fs.readFileSync('.m', 'utf8')) + 1 : 1;",
        "fs.writeFileSync('.m', String(n));",
        "if (n === 1) process.exit(1);",
        "console.log('ok');",
        "",
      ].join("\n"),
    });
    for (const bad of [0, -1, 1.5, MAX_REPEAT + 1]) {
      await expect(runAndRecord(repo, { command: "true", repeat: bad })).rejects.toThrow(`repeat must be a whole number from 1 to ${MAX_REPEAT}.`);
    }

    // Cancellation stops mid-repeat and writes no entry.
    const marker = join(tempDir("va-rep-cancel-"), "started");
    const ac = new AbortController();
    const timer = setInterval(() => {
      if (existsSync(marker)) {
        clearInterval(timer);
        ac.abort();
      }
    }, 40);
    try {
      await expect(
        withCancel(ac.signal, () => runAndRecord(repo, { command: "node slow.js", repeat: 3, env: { MARKER: marker } })),
      ).rejects.toThrow(CommandCancelled);
      expect(readEntries(currentRun(repo))).toEqual([]);
    } finally {
      clearInterval(timer);
    }

    // MCP run_check returns flaky guidance when runs disagree.
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], stderr: "pipe" });
    const client = new Client({ name: "test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "run_check", arguments: { repo, command: "node flip.js", name: "mcp-flip", repeat: 2 } });
      const body = JSON.parse((res.content as { type: string; text: string }[])[0]!.text) as {
        repeat: number;
        passes: number;
        flaky: boolean;
        next: string;
      };
      expect(body).toMatchObject({ repeat: 2, passes: 1, flaky: true });
      expect(body.next).toContain("passed 1 of 2 runs");
    } finally {
      await client.close();
    }
  });
});

describe("smarter va plan (stateful property tests, mutation tools, Verus for Rust)", () => {
  it("recommends stateful property tests when survey finds state machines, caches, or stores", () => {
    const tsRepo = makeRepo({
      "package.json": JSON.stringify({ name: "cache-lib", scripts: { test: "vitest" } }),
      "src/cache.ts": [
        "export class LruCache {",
        "  transitions = { open: ['closed'] };",
        "  stateMachine = true;",
        "  transitionTo(s: string) { return s; }",
        "  expiresAt() { return Date.now() + 60_000; }",
        "  retry = 3;",
        "  backoff() { return this.retry * 100; }",
        "}",
        "",
      ].join("\n"),
    });
    const tsPlan = planVerification(surveyRepo(tsRepo));
    const tsProp = tsPlan.lanes.find((l) => l.lane === "property")!;
    expect(tsProp.verdict).toBe("optional");
    expect(tsProp.targets).toContain("src/cache.ts");
    expect(tsProp.why).toMatch(/Stateful/i);
    expect(tsProp.steps.join("\n")).toContain("fc.commands");

    const pyRepo = makeRepo({
      "pyproject.toml": "[project]\nname = 'q'\ndependencies = []\n",
      "src/session_store.py": [
        "import threading",
        "lock = threading.Lock()",
        "class SessionMachine:",
        "    transitions = {'init': ['active']}",
        "    def transition_to(self, s, retry=3):",
        "        with lock:",
        "            return self.transitions.get(s) if retry else None",
        "",
      ].join("\n"),
    });
    const pyPlan = planVerification(surveyRepo(pyRepo));
    const pyProp = pyPlan.lanes.find((l) => l.lane === "property")!;
    expect(pyProp.verdict).toBe("optional");
    expect(pyProp.steps.join("\n")).toContain("RuleBasedStateMachine");
  });

  it("names language-specific mutation testing tools in the unit lane and detects existing ones without npx", () => {
    // TypeScript -> Stryker (no npx or untrusted repo-dir npm install in setup/steps, S1)
    const tsPlan = planVerification(surveyRepo(makeRepo({
      "package.json": JSON.stringify({ name: "ts-app", devDependencies: { vitest: "^1" }, scripts: { test: "vitest" } }),
      "src/a.ts": "export const x = 1;\n",
    })));
    const tsUnit = tsPlan.lanes.find((l) => l.lane === "unit")!;
    expect(tsUnit.tools.map((t) => t.name)).toContain("Stryker");
    expect(tsUnit.steps.join("\n")).toContain("Stryker");
    expect(tsUnit.tools.map((t) => t.setup ?? "").join("\n")).not.toMatch(/\bnpx\b|\bnpm i\b/);

    // Python with mutmut installed -> detected and not duplicated
    const pySurvey = surveyRepo(makeRepo({
      "pyproject.toml": "[project]\nname = 'p'\n[project.optional-dependencies]\ndev = ['pytest', 'mutmut>=3']\n",
      "src/a.py": "def f(x): return x + 1\n",
    }));
    expect(pySurvey.testing.frameworks.map((f) => f.claim)).toContain("mutmut (mutation testing)");
    const pyUnit = planVerification(pySurvey).lanes.find((l) => l.lane === "unit")!;
    expect(pyUnit.tools.filter((t) => /mutmut/i.test(t.name))).toHaveLength(1);

    // Rust without cargo-mutants -> suggests cargo-mutants from home folder; with mutants.toml -> detected
    const rsPlain = planVerification(surveyRepo(makeRepo({
      "Cargo.toml": "[package]\nname = 'r'\nversion = '0.1.0'\n",
      "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    }))).lanes.find((l) => l.lane === "unit")!;
    const cmTool = rsPlain.tools.find((t) => t.name === "cargo-mutants");
    expect(cmTool?.setup).toBe("(cd ~ && cargo install --locked cargo-mutants)");

    const rsSurvey = surveyRepo(makeRepo({
      "Cargo.toml": "[package]\nname = 'r'\nversion = '0.1.0'\n",
      ".cargo/mutants.toml": "timeout = 60\n",
      "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    }));
    expect(rsSurvey.verification.map((v) => v.claim)).toContain("cargo-mutants mutation testing");

    // Java/Gradle with PIT detected
    const javaSurvey = surveyRepo(makeRepo({
      "build.gradle": "plugins { id 'info.solidsoft.pitest' version '1.15.0' }\n",
      "src/Main.java": "class Main {}\n",
    }));
    expect(javaSurvey.testing.frameworks.map((f) => f.claim)).toContain("PIT (mutation testing)");
    const javaUnit = planVerification(javaSurvey).lanes.find((l) => l.lane === "unit")!;
    expect(javaUnit.tools.filter((t) => /PIT/i.test(t.name))).toHaveLength(1);

    // Rust primary repo with a Python helper using mutmut still recommends cargo-mutants, not mutmut (S5).
    const polySurvey = surveyRepo(makeRepo({
      "Cargo.toml": "[package]\nname = 'core'\nversion = '0.1.0'\n",
      "src/lib.rs": "pub fn a() -> i32 { 1 }\n",
      "src/b.rs": "pub fn b() -> i32 { 2 }\n",
      "helper/pyproject.toml": "[project]\nname = 'h'\n[project.optional-dependencies]\ndev = ['mutmut>=3']\n",
      "helper/run.py": "print(1)\n",
    }));
    const polyUnit = planVerification(polySurvey).lanes.find((l) => l.lane === "unit")!;
    expect(polyUnit.tools.map((t) => t.name)).toContain("cargo-mutants");
    expect(polyUnit.steps.join("\n")).toContain("cargo-mutants");
    expect(polyUnit.steps.join("\n")).not.toContain("Optionally run mutmut");

    // C# primary repo with JS @stryker-mutator/core in a frontend still recommends Stryker.NET, not JS Stryker (S5).
    const csPoly = surveyRepo(makeRepo({
      "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
      "src/A.cs": "class A {}\n",
      "src/B.cs": "class B {}\n",
      "web/package.json": JSON.stringify({ name: "web", devDependencies: { "@stryker-mutator/core": "^8" } }),
      "web/app.js": "console.log(1);\n",
    }));
    const csUnit = planVerification(csPoly).lanes.find((l) => l.lane === "unit")!;
    expect(csUnit.tools.map((t) => t.name)).toContain("Stryker.NET");
    expect(csUnit.steps.join("\n")).toContain("Stryker.NET");

    // Go primary repo (no mapped Go mutation tool) with a Python helper using mutmut does NOT recommend mutmut (S5).
    const goPoly = surveyRepo(makeRepo({
      "go.mod": "module example.com/app\n\ngo 1.22\n",
      "main.go": "package main\nfunc main() {}\n",
      "util.go": "package main\nfunc add(a, b int) int { return a + b }\n",
      "helper/pyproject.toml": "[project]\nname = 'h'\n[project.optional-dependencies]\ndev = ['mutmut>=3']\n",
      "helper/run.py": "print(1)\n",
    }));
    const goPlan = planVerification(goPoly);
    const goUnit = goPlan.lanes.find((l) => l.lane === "unit")!;
    expect(goUnit.tools.map((t) => t.name).join(" ")).not.toContain("mutmut");
    expect(goUnit.steps.join("\n")).not.toContain("mutmut");
    expect(formatPlan(goPlan)).not.toContain("mutmut");

    // Rust repo with loom ("concurrency permutation testing") keeps loom in unit tools and still recommends cargo-mutants (S6).
    const rsLoom = planVerification(surveyRepo(makeRepo({
      "Cargo.toml": '[package]\nname = "conc"\nversion = "0.1.0"\n[dev-dependencies]\nloom = "0.7"\n',
      "src/lib.rs": "pub fn f() -> i32 { 1 }\n",
    }))).lanes.find((l) => l.lane === "unit")!;
    expect(rsLoom.tools.map((t) => t.name)).toContain("loom (concurrency permutation testing)");
    expect(rsLoom.tools.map((t) => t.name)).toContain("cargo-mutants");
  });

  it("ignores comments (including nested Rust block comments), strings, descriptions, keywords, and Cargo [features], while finding proofs after Rust char literals (S2, S3)", () => {
    // Rust comments (including nested block comments), strings, and raw strings mentioning verus! { / #[kani::proof]
    const falseRust = surveyRepo(makeRepo({
      "Cargo.toml": [
        "[package]",
        'name = "demo"',
        'version = "0.1.0"',
        "# [package.metadata.mutants]",
        "# cargo-mutants = \"1\"",
        "[features]",
        "vstd = []",
        "",
      ].join("\n"),
      "src/lib.rs": [
        "// verus! { proof fn fake() {} }",
        "/* outer /* inner */ verus! { proof fn nested() {} } #[kani::proof] fn k() {} */",
        'pub const A: &str = "verus! { proof fn in_str() {} }";',
        'pub const B: &str = r#"verus! { proof fn in_raw() {} }"#;',
        'pub const C: &[u8] = br#"{"msg":"verus! { } #[kani::proof]"}"#;',
        'pub const D: &core::ffi::CStr = cr#"verus! { } #[kani::proof]"#;',
        "",
      ].join("\n"),
    }));
    expect(falseRust.verification.map((v) => v.claim)).not.toContain("Verus formal proofs");
    expect(falseRust.verification.map((v) => v.claim)).not.toContain("Kani proof harnesses");
    expect(falseRust.testing.frameworks.map((f) => f.claim)).not.toContain("Verus (formal verification)");
    expect(falseRust.testing.frameworks.map((f) => f.claim)).not.toContain("cargo-mutants (mutation testing)");
    expect(planVerification(falseRust).lanes.find((l) => l.lane === "formal")!.verdict).not.toBe("present");

    // Genuine Verus and Kani proofs AFTER a Rust double-quote char literal must still be detected (S2).
    const charLitRust = surveyRepo(makeRepo({
      "Cargo.toml": '[package]\nname = "charlit"\nversion = "0.1.0"\n',
      "src/lib.rs": [
        "const QUOTE: char = '\"';",
        "#[kani::proof]",
        "fn check_quote() { assert!(QUOTE == '\"'); }",
        "verus! {",
        "proof fn ok() {}",
        "}",
        "",
      ].join("\n"),
    }));
    expect(charLitRust.verification.map((v) => v.claim)).toContain("Kani proof harnesses");
    expect(charLitRust.verification.map((v) => v.claim)).toContain("Verus formal proofs");

    // Python description, pyproject keywords, and setup.py keywords after closing `]` on a multiline install_requires are not dependencies (S3).
    const falsePy = surveyRepo(makeRepo({
      "pyproject.toml": '[project]\nname = "wrap"\ndescription = "A wrapper around mutmut"\nkeywords = ["mutmut"]\ndependencies = ["pytest"]\n',
      "setup.py": 'setup(\n  install_requires=[\n    "requests"], keywords=["mutmut"],\n)\n',
      "src/app.py": "def f(): return 1\n",
    }));
    expect(falsePy.testing.frameworks.map((f) => f.claim)).not.toContain("mutmut (mutation testing)");

    // setup.py with extras brackets inside a quoted string ("requests[socks]") still finds a subsequent mutmut entry (S3).
    const setupPyExtras = surveyRepo(makeRepo({
      "setup.py": 'setup(install_requires=["requests[socks]", "mutmut>=3.0"])\n',
      "src/app.py": "def f(): return 1\n",
    }));
    expect(setupPyExtras.testing.frameworks.map((f) => f.claim)).toContain("mutmut (mutation testing)");

    // setup.cfg with a pinned dependency (==) before mutmut still detects mutmut (S3).
    const setupCfgPy = surveyRepo(makeRepo({
      "setup.cfg": "[options]\ninstall_requires =\n    requests==2.32.3\n    mutmut>=3.0\n",
      "src/app.py": "def f(): return 1\n",
    }));
    expect(setupCfgPy.testing.frameworks.map((f) => f.claim)).toContain("mutmut (mutation testing)");

    // Commented Gradle plugin, single/multiline Gradle description examples, and Maven description/comment mentioning PIT are not PIT declarations (S3).
    const falseGradle = surveyRepo(makeRepo({
      "build.gradle": [
        "// id 'info.solidsoft.pitest'",
        '/* id("info.solidsoft.pitest") */',
        'description = "Example: id \'info.solidsoft.pitest\'"',
        'description = """',
        "id 'info.solidsoft.pitest'",
        '"""',
        "plugins { id 'java' }",
        "",
      ].join("\n"),
      "src/Main.java": "class Main {}\n",
    }));
    expect(falseGradle.testing.frameworks.map((f) => f.claim)).not.toContain("PIT (mutation testing)");

    const falsePom = surveyRepo(makeRepo({
      "pom.xml": "<project><description>Mentions pitest and org.pitest</description><!-- <groupId>org.pitest</groupId> --></project>\n",
      "src/Main.java": "class Main {}\n",
    }));
    expect(falsePom.testing.frameworks.map((f) => f.claim)).not.toContain("PIT (mutation testing)");
  });

  it("lists Verus for Rust in the formal lane and detects existing Verus proofs", () => {
    const rsPlain = planVerification(surveyRepo(makeRepo({
      "Cargo.toml": "[package]\nname = 'lock'\nversion = '0.1.0'\n",
      "src/lock.rs": "use std::sync::Mutex;\npub fn acquire(m: &Mutex<i32>) { let _g = m.lock(); }\n",
    })));
    const formal = rsPlain.lanes.find((l) => l.lane === "formal")!;
    expect(formal.tools.map((t) => t.name)).toContain("Verus");
    expect(formal.steps.join("\n")).toContain("Verus");

    // Detecting verus! { in .rs marks formal present
    const rsVerus = makeRepo({
      "Cargo.toml": "[package]\nname = 'verified'\nversion = '0.1.0'\n",
      "src/lib.rs": "verus! {\nproof fn ok() {}\n}\n",
    });
    const verusSurvey = surveyRepo(rsVerus);
    expect(verusSurvey.verification.map((v) => v.claim)).toContain("Verus formal proofs");
    expect(planVerification(verusSurvey).lanes.find((l) => l.lane === "formal")!.verdict).toBe("present");

    // Detecting vstd in Cargo.toml records Verus under verification (not unit test frameworks) without claiming formal checks already exist until actual proofs are present.
    const rsVstd = makeRepo({
      "Cargo.toml": "[package]\nname = 'verified2'\nversion = '0.1.0'\n[dependencies]\nvstd = '0.0.1'\n",
      "src/lib.rs": "pub fn f() {}\n",
    });
    writeFileSync(join(rsVstd, "src/extra.rs"), "pub fn g() {}\n");
    const vstdSurvey = surveyRepo(rsVstd);
    expect(vstdSurvey.verification.map((v) => v.claim)).toContain("Verus dependency in Cargo.toml");
    expect(vstdSurvey.testing.frameworks.map((f) => f.claim)).not.toContain("Verus (formal verification)");
    const vstdPlan = planVerification(vstdSurvey);
    expect(vstdPlan.lanes.find((l) => l.lane === "unit")!.tools.map((t) => t.name).join("\n")).not.toMatch(/Verus/i);
    expect(vstdPlan.lanes.find((l) => l.lane === "formal")!.verdict).not.toBe("present");
  });
});
