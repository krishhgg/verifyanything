import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fakeGitHub, cleanupTemp, git, LEAP_REPO, makeRepo, tempDir } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "dist", "cli.js");

afterAll(cleanupTemp);

function va(cwd: string, ...args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe("MCP server", () => {
  it("caps check_determinism's times at 1000, as va same --times does", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: makeRepo({ "a.txt": "a\n" }), stderr: "ignore" }));
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "check_determinism")!;
      expect((tool.inputSchema.properties as Record<string, { maximum?: number }>).times!.maximum).toBe(1000);
    } finally {
      await client.close();
    }
  });

  it("lists tools and prompts and runs a fail-first check", async () => {
    const repo = makeRepo(LEAP_REPO);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toEqual(
        expect.arrayContaining(["survey_repo", "plan_verification", "register_check", "run_check", "run_affected_checks", "check_can_fail", "check_determinism", "record_artifact", "evidence_report", "verification_drift", "publish_evidence", "doctor"]),
      );
      const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
      expect(prompts).toEqual(["set_up_verification", "verify_change", "maintain_verification"]);

      const survey = await client.callTool({ name: "survey_repo", arguments: {} });
      const s = JSON.parse((survey.content as { text: string }[])[0]!.text);
      expect(s.root).toBe(repo);
      expect(s.commands.map((c: { command: string }) => c.command)).toContain("npm test");

      await client.callTool({ name: "register_check", arguments: { id: "unit", lane: "unit", command: "npm test", covers: ["src/**"], syncCommit: "HEAD" } });
      const cf = await client.callTool({
        name: "check_can_fail",
        arguments: { checkId: "unit", description: "every year is a leap year", edits: [{ file: "src/leap.js", find: "return year % 4 === 0;", replace: "return true;" }] },
      });
      const cfr = JSON.parse((cf.content as { text: string }[])[0]!.text);
      expect(cfr.verdict).toBe("can-fail");
      expect(cfr.restored).toBe(true);

      const report = await client.callTool({ name: "evidence_report", arguments: { notVerified: ["dates before 1582"] } });
      const text = (report.content as { text: string }[])[0]!.text;
      expect(text).toContain("`unit` passes on this code and fails when every year is a leap year");

      const bad = await client.callTool({ name: "run_check", arguments: { checkId: "missing" } });
      expect(bad.isError).toBe(true);

      const publish = await client.callTool({ name: "publish_evidence", arguments: {} });
      expect(publish.isError).toBe(true);
      expect((publish.content as { text: string }[])[0]!.text).toMatch(/No git remote/);
    } finally {
      await client.close();
    }
  });
});

describe("MCP tool results", () => {
  it("stay short when a command prints one huge line", async () => {
    // A JSON reporter, a minified bundle, or a snapshot can print megabytes on one line.
    const repo = makeRepo({
      "big.js": 'process.stdout.write(JSON.stringify({ snapshot: "x".repeat(5e6) })); process.exitCode = 1;\n',
      "replay.js": 'process.stdout.write("y".repeat(2e6) + Math.random());\n',
    });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
    const size = async (name: string, args: Record<string, unknown>): Promise<number> => {
      const r = await client.callTool({ name, arguments: args });
      return (r.content as { text: string }[])[0]!.text.length;
    };
    try {
      expect(await size("run_check", { command: "node big.js" })).toBeLessThan(10_000);
      expect(await size("check_determinism", { commands: ["node replay.js"], times: 2 })).toBeLessThan(10_000);
      await client.callTool({ name: "register_check", arguments: { id: "big", lane: "unit", command: "node big.js" } });
      expect(await size("run_affected_checks", {})).toBeLessThan(10_000);
    } finally {
      await client.close();
    }
  });
});

describe("CLI", () => {
  it("runs the main commands end to end", () => {
    const repo = makeRepo(LEAP_REPO);
    expect(va(repo, "--version").out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(va(repo, "survey").out).toContain("npm test");
    const plan = va(repo, "plan", "--write");
    expect(plan.code).toBe(0);
    expect(existsSync(join(repo, ".verify", "PLAN.md"))).toBe(true);

    expect(va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "src/**,test/**", "--sync", "--", "npm", "test").code).toBe(0);
    const checks = va(repo, "checks");
    expect(checks.out).toContain("never seen failing");
    expect(checks.out).toContain("in sync");

    const cf = va(repo, "can-fail", "--check", "unit", "--edit", "src/leap.js", "--find", "year % 400 === 0", "--replace", "false", "--describe", "the 400-year rule is removed");
    expect(cf.code).toBe(0);
    expect(cf.out).toContain("can fail");
    expect(va(repo, "checks").out).toContain("seen failing");

    const never = va(repo, "can-fail", "--edit", "package.json", "--find", '"version": "1.0.0"', "--replace", '"version": "1.0.1"', "--", "npm test");
    expect(never.code).toBe(1);
    expect(never.out).toContain("never-fails");

    const same = va(repo, "same", "--times", "2", "--", "node", "-e", "console.log(42)");
    expect(same.code).toBe(0);
    expect(same.out).toContain("deterministic");
    const failing = va(repo, "same", "--times", "2", "--", "node", "-e", "console.log(42); process.exit(3)");
    expect(failing.code).toBe(1);
    expect(failing.out).toContain("exited with code 3, not 0");
    expect(failing.out).toContain("If exit code 3 is expected, rerun with --expect-exit 3.");
    const expected = va(repo, "same", "--times", "2", "--expect-exit", "3", "--", "node", "-e", "console.log(42); process.exit(3)");
    expect(expected.code).toBe(0);
    expect(expected.out).toContain("each exited with code 3, as expected");
    expect(va(repo, "same", "--expect-exit", "x", "--", "node", "-e", "0").err).toContain("--expect-exit must be a whole number");

    const run = va(repo, "run", "--", "node -e 'process.exit(2)'");
    expect(run.code).toBe(1);
    expect(run.out).toContain("FAIL (exit 2)");

    expect(va(repo, "note", "Leap seconds are out of scope").code).toBe(0);
    const report = va(repo, "report");
    expect(report.out).toContain("### Seen failing first");
    expect(report.out).toContain("- Leap seconds are out of scope");

    // On main with no remote, HEAD as the base selects by uncommitted changes.
    const affected = va(repo, "affected", "--base", "HEAD", "--json");
    expect(JSON.parse(affected.out).changed).toEqual([".verify/.gitignore", ".verify/PLAN.md", ".verify/checks.json", ".verify/plan.json"]);

    const drift = va(repo, "drift", "--strict");
    expect(drift.code).toBe(0);

    const unknown = va(repo, "frobnicate");
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("Unknown command");
  });

  it("previews setup without writing, then applies with --yes", () => {
    const home = tempDir("va-home-");
    const preview = va(home, "setup", "--home", home, "--client", "cursor", "--launcher", "local");
    expect(preview.code).toBe(1);
    expect(preview.out).toContain("Rerun with --yes");
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
    const dry = va(home, "setup", "--home", home, "--client", "cursor", "--dry-run", "--json");
    expect(JSON.parse(dry.out).status).toBe("planned");
    const applied = va(home, "setup", "--home", home, "--client", "cursor", "--launcher", "local", "--yes");
    expect(applied.code).toBe(0);
    const cfg = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(cfg.mcpServers.verifyanything.args).toEqual([CLI, "mcp"]);
    const doctor = va(home, "doctor", "--home", home, "--json");
    const cursor = JSON.parse(doctor.out).clients.find((c: { id: string }) => c.id === "cursor");
    expect(cursor.registration).toBe("ours");
    expect(cursor.skill).toBe("ours");
  });

  it("publishes evidence to a branch without touching the working tree", () => {
    const repo = makeRepo(LEAP_REPO);
    const bare = fakeGitHub(repo);
    va(repo, "run", "--", "npm", "test");
    const preview = va(repo, "publish");
    expect(preview.out).toContain("verify-evidence/");
    const fingerprint = (): string => /--yes --plan ([0-9a-f]{12})/.exec(va(repo, "publish").out)![1]!;
    const pushed = va(repo, "publish", "--yes", "--plan", fingerprint(), "--json");
    expect(pushed.code).toBe(0);
    const r = JSON.parse(pushed.out);
    expect(git(bare, "branch", "--list", "verify-evidence/*")).toContain(r.runId);
    expect(git(bare, "show", `${r.commit}:REPORT.md`)).toContain("## Verification");
    va(repo, "note", "Checked again after the first push");
    const again = va(repo, "publish", "--yes", "--plan", fingerprint());
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(again.out).toContain(`on top of the earlier push (${r.commit.slice(0, 10)})`);
    expect(git(bare, "show", `verify-evidence/${r.runId}:REPORT.md`)).toContain("Checked again after the first push");
    expect(git(repo, "status", "--porcelain", "--", "src", "test", "package.json")).toBe("");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });
});

describe("publish approval", () => {
  function setup(): { repo: string; bare: string } {
    const repo = makeRepo({ ...LEAP_REPO, "shot.png": "png", "after.png": "after" });
    const bare = fakeGitHub(repo);
    return { repo, bare };
  }

  it("va attach refuses a secret, and va publish names each file's source and pushes only the plan it showed", () => {
    const { repo, bare } = setup();
    writeFileSync(join(repo, ".env"), "STRIPE_SECRET_KEY=sk_live_abc123\n");
    const secret = va(repo, "attach", ".env", "--label", "Checkout page after coupon");
    expect(secret.code).toBe(1);
    expect(secret.err).toContain(`Refused to keep ${join(repo, ".env")}. It looks like a secret because it is named .env.`);
    expect(va(repo, "attach", "shot.png", "--label", "Cart").out).toBe("Kept Cart from shot.png as artifacts/01-cart.png.\n");

    const preview = va(repo, "publish");
    expect(preview.out).toContain("  artifacts/01-cart.png  from shot.png, 3 B, nothing masked\n");
    expect(preview.out).toContain("Pushed with nothing masked: artifacts/01-cart.png. va cannot read text in images or video, and its masking covers common credential formats, not every one. Look at each before you agree.\n");
    const fingerprint = /--yes --plan ([0-9a-f]{12})/.exec(preview.out)?.[1];
    expect(fingerprint).toBeDefined();
    va(repo, "attach", "after.png", "--label", "Added after the preview");
    const stale = va(repo, "publish", "--yes", "--plan", fingerprint!);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("changed since the plan");
    expect(git(bare, "for-each-ref")).toBe("");
  });

  it("va publish --yes pushes nothing without the fingerprint of the plan the person approved", () => {
    const { repo, bare } = setup();
    va(repo, "attach", "shot.png", "--label", "Cart");
    const unsigned = va(repo, "publish", "--yes");
    expect(unsigned.code).toBe(2);
    expect(unsigned.err).toContain("Pushing needs the plan's fingerprint. Run va publish, show the person the plan, then run va publish --yes --plan <fingerprint>.");
    expect(git(bare, "for-each-ref")).toBe("");
  });

  it("publish_evidence pushes only with the fingerprint of the plan the person saw", async () => {
    const { repo, bare } = setup();
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
    const call = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text };
    };
    try {
      await call("record_artifact", { path: "shot.png", label: "Cart" });
      const planned = JSON.parse((await call("publish_evidence", {})).text);
      expect(planned.plan.artifacts).toEqual([{ file: "artifacts/01-cart.png", label: "Cart", source: "shot.png", bytes: 3, masking: "read" }]);
      expect(planned.plan.unmasked).toEqual([{ file: "artifacts/01-cart.png", label: "Cart", why: "text in which va found no credential to mask" }]);
      expect(planned.next).toContain("Name each artifact in unmasked");
      expect(planned.next).toContain(`fingerprint: "${planned.plan.fingerprint}"`);

      const unsigned = await call("publish_evidence", { confirm: true });
      expect(unsigned).toMatchObject({ isError: true });
      expect(unsigned.text).toContain("Pass the fingerprint of the plan the person approved");
      expect(git(bare, "for-each-ref")).toBe("");

      const pushed = await call("publish_evidence", { confirm: true, fingerprint: planned.plan.fingerprint });
      expect(pushed.isError).toBe(false);
      expect(pushed.text).toMatch(/^Pushed 2 files to origin/);
    } finally {
      await client.close();
    }
  });
});

describe("test build", () => {
  it("builds dist/ once in the vitest globalSetup, never from a test file", () => {
    // Two files that rebuild dist/ at once let one import a half-written file.
    const builds = [/\b(?:execProgram|execFileSync|execSync|spawnSync|spawn)\(\s*(?:["']npm run build["']|["']npm["'],\s*\[\s*["']run["'],\s*["']build["'])/, /tsconfig\.build\.json/];
    const offenders = readdirSync(join(ROOT, "test"))
      .filter((f) => f.endsWith(".test.ts"))
      .filter((f) => builds.some((re) => re.test(readFileSync(join(ROOT, "test", f), "utf8").replace(/\/\/.*$/gm, "").replace(/const builds = .*$/m, ""))));
    expect(offenders).toEqual([]);
  });
});
