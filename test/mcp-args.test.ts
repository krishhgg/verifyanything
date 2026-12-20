// What the MCP tools make of their arguments. Some clients send "" for an argument the model left out, so
// an empty optional string must mean the same as leaving it out. A repo path must be absolute on the
// platform the server runs on. And the tool annotations must not tell a client that a tool which runs
// any shell command is harmless.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

type Call = (tool: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

async function withServer<T>(cwd: string, fn: (call: Call, client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd, stderr: "ignore" }));
  try {
    return await fn(async (tool, args) => {
      const r = await client.callTool({ name: tool, arguments: args });
      return { isError: Boolean(r.isError), text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
    }, client);
  } finally {
    await client.close();
  }
}

/** A repo on branch feat, one commit past main, with a github.com remote, one check per folder, and a note in the current run. */
function featRepo(): string {
  const repo = makeRepo({ "src/a.js": "export const f = () => 1;\n" });
  git(repo, "remote", "add", "origin", "git@github.com:acme/leap.git");
  git(repo, "config", "core.sshCommand", "false");
  git(repo, "checkout", "-q", "-b", "feat");
  writeFiles(repo, { "src/b.js": "export const g = 2;\n" });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feat");
  for (const args of [["src", "src/**"], ["docs", "docs/**"]]) {
    const r = va(repo, "checks", "add", args[0]!, "--lane", "unit", "--covers", args[1]!, "--", "node -e 0");
    expect(r.code, r.err).toBe(0);
  }
  const note = va(repo, "note", "--kind", "note", "some evidence");
  expect(note.code, note.err).toBe(0);
  return repo;
}

describe("an empty optional string means the argument was left out", () => {
  it("publish_evidence plans the current run for runId and remote given as empty", async () => {
    const repo = featRepo();
    await withServer(repo, async (call) => {
      const plain = await call("publish_evidence", { repo });
      expect(plain.isError, plain.text).toBe(false);
      const fingerprint = (JSON.parse(plain.text) as { plan: { fingerprint: string } }).plan.fingerprint;
      for (const args of [{ runId: "" }, { remote: "" }, { runId: " ", remote: "" }]) {
        const r = await call("publish_evidence", { repo, ...args });
        expect(r.isError, `${JSON.stringify(args)}: ${r.text}`).toBe(false);
        expect((JSON.parse(r.text) as { plan: { fingerprint: string } }).plan.fingerprint).toBe(fingerprint);
      }
    });
  });

  it("returns the same red comparison through check_can_fail", async () => {
    const repo = makeRepo({
      "src/state": "good",
      "test/run.cjs": "if (require('node:fs').readFileSync('src/state','utf8') === 'bad') {console.error('wrong year 1900'); process.exit(1)}",
    });
    const baseCommit = git(repo, "rev-parse", "HEAD");
    writeFiles(repo, { "src/state": "bad" });
    await withServer(repo, async (call) => {
      const r = await call("check_can_fail", { command: "node test/run.cjs", againstRef: "HEAD", times: 2, expect: "wrong year" });
      expect(JSON.parse(r.text)).toMatchObject({
        verdict: "inverted", restored: true, comparison: { status: "candidate-only", baseCommit },
        explanation: expect.stringContaining("passed on the base"),
      });
    });
  });

  it("check_can_fail runs the edits break when patch, againstRef, checkId, and name are empty", async () => {
    const repo = featRepo();
    await withServer(repo, async (call) => {
      const r = await call("check_can_fail", {
        repo,
        command: "grep -q 1 src/a.js",
        edits: [{ file: "src/a.js", find: "1", replace: "2" }],
        patch: "",
        againstRef: "",
        checkId: "",
        name: "",
        expect: "",
      });
      expect(r.isError, r.text).toBe(false);
      expect((JSON.parse(r.text) as { verdict: string; explanation: string }).verdict).toBe("can-fail");
      expect(r.text).not.toMatch(/changed or was removed/);
    });
    const report = va(repo, "report");
    expect(report.out).toContain("grep -q 1 src/a.js");
    expect(report.out).not.toContain("(empty)");
  });

  it("does not suggest clearing a reproduction when its runner ran zero tests", async () => {
    const repo = featRepo();
    const added = va(repo, "checks", "add", "known", "--lane", "unit", "--covers", "lib/**", "--reproduces", "bug", "--", "node", "-e", "console.log('# tests 0')");
    expect(added.code, added.err).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "reproduction");
    writeFiles(repo, { "lib/one.js": "x" });
    await withServer(repo, async (call) => {
      const result = await call("run_affected_checks", { repo, base: "HEAD", strict: true });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.text)).toMatchObject({ issues: [{ code: "no-tests" }] });
      expect(result.text).not.toContain("looks fixed");
    });
  });

  it("rejects a Node test suite with no executed tests in strict mode", async () => {
    const repo = makeRepo({ "lib/one.js": "ok", "skip.cjs": "require('node:test').skip('deferred', () => {});" });
    const added = va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "lib/**", "--", "node", "--test", "skip.cjs");
    expect(added.code, added.err).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "register skipped test");
    writeFiles(repo, { "lib/one.js": "change" });
    await withServer(repo, async (call) => {
      const result = await call("run_affected_checks", { repo, base: "HEAD", strict: true });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.text)).toMatchObject({ issues: [{ code: "no-tests" }], results: [{ passed: true, gatePassed: false }] });
      const regular = await call("run_affected_checks", { repo, base: "HEAD" });
      expect(JSON.parse(regular.text).results).toMatchObject([{ passed: true, gatePassed: true }]);
    });
  });

  it("keeps a strict rejection in the report even when the underlying command succeeds", async () => {
    const repo = makeRepo({ "lib/one.js": "ok" });
    const added = va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "lib/**", "--", "git", "rm", "--cached", ".verify/checks.json");
    expect(added.code, added.err).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "stage registry removal from the check");
    writeFiles(repo, { "lib/one.js": "change" });
    await withServer(repo, async (call) => {
      const result = await call("run_affected_checks", { repo, base: "HEAD", strict: true });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.text)).toMatchObject({ issues: [{ code: "changed-during-run" }], results: [{ passed: true, gatePassed: false }] });
      const report = await call("evidence_report", { repo, close: true });
      expect(report.isError).toBe(false);
      expect(report.text).toMatch(/### Not verified[\s\S]*Strict verification failed.*changed during verification/);
    });
  });

  it("reports affected command failures as tool errors unless they confirm a registered bug", async () => {
    const repo = makeRepo({ "lib/check.js": "console.error('wrong year'); process.exit(1);" });
    await withServer(repo, async (call) => {
      for (const known of [false, true]) {
        const flags = known ? ["--reproduces", "century", "--expect", "wrong year"] : [];
        const added = va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "lib/**", ...flags, "--", "node", "lib/check.js");
        expect(added.code, added.err).toBe(0);
        git(repo, "add", "-A");
        git(repo, "commit", "-qm", "register check");
        writeFiles(repo, { "lib/input": known ? "known" : "new" });
        const result = await call("run_affected_checks", { repo, base: "HEAD" });
        expect(result.isError).toBe(!known);
        expect(JSON.parse(result.text).results).toMatchObject([{ passed: false, gatePassed: known }]);
        expect(va(repo, "affected", "--base", "HEAD", "--run").code).toBe(known ? 0 : 1);
        if (known) {
          const strict = await call("run_affected_checks", { repo, base: "HEAD", strict: true });
          expect(strict.isError).toBe(true);
          expect(JSON.parse(strict.text)).toMatchObject({ issues: [{ code: "reproduction" }], results: [{ passed: false, gatePassed: false }] });
        }
      }
    });
  });

  it("refuses an empty run with a pending break in both adapters", async () => {
    const repo = featRepo();
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "register checks");
    writeFiles(repo, {
      "shared/century.js": "broken\n",
      ".verify/can-fail.lock/1.json": JSON.stringify({ version: 2, id: "x", pid: 1, host: "devbox", startedAt: "", state: "breaking", snapshots: [] }),
    });
    const run = va(repo, "affected", "--base", "HEAD", "--run");
    expect(run.code, run.out).not.toBe(0);
    expect(run.err).toContain("break on disk");
    await withServer(repo, async (call) => {
      const preview = await call("run_affected_checks", { repo, base: "HEAD", run: false });
      expect(JSON.parse(preview.text)).toMatchObject({ selected: 0, unmapped: ["shared/century.js"] });
      const result = await call("run_affected_checks", { repo, base: "HEAD" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("break on disk");
    });
  });

  it("reports uncovered paths even when a change selects no checks", async () => {
    const repo = featRepo();
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "register checks");
    writeFiles(repo, { "src/b.js": "export const g = 3;\n" });
    git(repo, "commit", "-qam", "change source");
    writeFiles(repo, { "shared/century.js": "module.exports = false;\n" });
    await withServer(repo, async (call) => {
      const mixed = await call("run_affected_checks", { repo, base: "HEAD~1", run: false });
      expect(mixed.isError).toBe(false);
      expect(JSON.parse(mixed.text)).toMatchObject({ unmapped: ["shared/century.js"], skipped: ["docs"] });
      const empty = await call("run_affected_checks", { repo, base: "HEAD" });
      expect(empty.isError).toBe(false);
      expect(JSON.parse(empty.text)).toMatchObject({ unmapped: ["shared/century.js"], results: [], selected: 0 });
      const blocked = await call("run_affected_checks", { repo, base: "HEAD~1", strict: true });
      expect(blocked.isError).toBe(true);
      expect(JSON.parse(blocked.text)).toMatchObject({ issues: [{ code: "unmapped" }], results: [], selected: 1 });
      const noBase = await call("run_affected_checks", { repo, base: "no-such-branch", strict: true, run: false });
      expect(noBase.isError).toBe(true);
      expect(JSON.parse(noBase.text)).toMatchObject({ issues: [{ code: "base-unavailable" }] });
      writeFiles(repo, Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`other/${n}.js`, ""])));
      const large = JSON.parse((await call("run_affected_checks", { repo, base: "HEAD", run: false })).text);
      expect(large.unmapped).toHaveLength(10);
      expect(large.unmappedCount).toBe(21);
      writeFiles(repo, { ".verify/checks.json": '{"version":1,"checks":[]}' });
      const missing = await call("run_affected_checks", { repo, base: "HEAD" });
      expect(missing.isError).toBe(true);
      expect(JSON.parse(missing.text)).toMatchObject({ error: expect.stringContaining("No checks registered") });
    });
  });

  it("run_check runs the command when checkId and name are empty, and run_affected_checks picks the default base", async () => {
    const repo = featRepo();
    await withServer(repo, async (call) => {
      const run = await call("run_check", { repo, checkId: "", command: "node -e 0", name: "" });
      expect(run.isError, run.text).toBe(false);
      expect(JSON.parse(run.text)).toMatchObject({ name: "node -e 0" });
      const affected = await call("run_affected_checks", { repo, base: "", run: false });
      expect(JSON.parse(affected.text)).toMatchObject({ base: "main", skipped: ["docs"] });
    });
  });

  it("register_check keeps description, proves, skill, and the sync commit when an update sends them empty", async () => {
    const repo = featRepo();
    writeFiles(repo, { ".agents/skills/verify-replay/SKILL.md": "---\nname: verify-replay\ndescription: replay\n---\n# Replay\nRun it twice.\n" });
    await withServer(repo, async (call) => {
      const kept = { description: "replay", proves: "two replays give the same hash", skill: ".agents/skills/verify-replay" };
      const first = await call("register_check", { repo, id: "replay", lane: "determinism", command: "node src/a.js", covers: ["src/**"], ...kept, syncCommit: "HEAD" });
      expect(first.isError, first.text).toBe(false);
      const synced = (JSON.parse(first.text) as { check: { syncCommit: string } }).check.syncCommit;
      const update = await call("register_check", { repo, id: "replay", lane: "determinism", command: "node --check src/a.js", description: "", proves: "", skill: "", syncCommit: "" });
      expect(update.isError, update.text).toBe(false);
      expect((JSON.parse(update.text) as { check: unknown }).check).toMatchObject({ ...kept, syncCommit: synced });
      const drift = await call("verification_drift", { repo });
      expect((JSON.parse(drift.text) as { featureMaps: unknown[] }).featureMaps).toEqual([]);
    });
  });

  it("survey_repo and restore_interrupted_break take an empty detail or resolve as left out", async () => {
    const repo = featRepo();
    await withServer(repo, async (call) => {
      const survey = await call("survey_repo", { repo, detail: "" });
      expect(survey.isError, survey.text).toBe(false);
      expect(JSON.parse(survey.text)).toMatchObject({ name: expect.any(String) });
      const restore = await call("restore_interrupted_break", { repo, resolve: "", forceStale: "" });
      expect(restore.isError, restore.text).toBe(false);
      expect(JSON.parse(restore.text)).toMatchObject({ unresolved: [] });
    });
  });

  it("va publish --run '' and --remote '' plan the current run, as va report --run '' reports it", () => {
    const repo = featRepo();
    const plain = va(repo, "publish", "--json");
    expect(plain.code, plain.err).toBe(1);
    const fingerprint = (JSON.parse(plain.out) as { plan: { fingerprint: string } }).plan.fingerprint;
    expect(fingerprint).toMatch(/\w/);
    for (const args of [["--run", ""], ["--remote", ""]]) {
      const r = va(repo, "publish", "--json", ...args);
      expect(r.err).not.toMatch(/No evidence to publish yet|No git remote/);
      expect((JSON.parse(r.out) as { plan: { fingerprint: string } }).plan.fingerprint).toBe(fingerprint);
    }
  });
});

describe.skipIf(process.platform === "win32")("a repo path in Windows form on Linux and macOS", () => {
  it("is refused as relative, and nothing lands in the server's folder", async () => {
    const outside = tempDir();
    await withServer(outside, async (call) => {
      for (const repo of ["C:/work/repo", "C:\\work\\repo", "\\work\\repo", "\\\\server\\share", "C:/.."]) {
        const r = await call("new_evidence_run", { repo });
        expect(r.isError, repo).toBe(true);
        expect(r.text).toContain(`repo must be an absolute path, not "${repo}"`);
      }
    });
    expect(existsSync(join(outside, ".verify"))).toBe(false);
    expect(existsSync(join(outside, "C:"))).toBe(false);
  });
});

describe("tool annotations", () => {
  it("never mark a tool that runs shell commands or rewrites files as non-destructive", async () => {
    await withServer(tempDir(), async (_call, client) => {
      const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.annotations ?? {}]));
      for (const name of ["check_can_fail", "run_check", "run_affected_checks", "check_determinism", "restore_interrupted_break", "register_check"]) {
        expect(tools.get(name)?.destructiveHint, name).not.toBe(false);
        expect(tools.get(name)?.readOnlyHint, name).not.toBe(true);
      }
    });
  });
});
