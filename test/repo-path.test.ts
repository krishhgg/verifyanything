// A mistyped repo path used to be treated as an empty repo. Read commands reported nothing and exited 0
// (`va drift --strict` passed a CI gate), and write commands created the folder and filed evidence there.
// The MCP tools did the same. A path that is not a folder must be an error that names it, before
// anything is written.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { repoRoot } from "../src/core/git.js";
import { cleanupTemp, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function withServer<T>(cwd: string, fn: (call: (tool: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>) => Promise<T>): Promise<T> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd, stderr: "ignore" }));
  try {
    return await fn(async (tool, args) => {
      const r = await client.callTool({ name: tool, arguments: args });
      return { isError: Boolean(r.isError), text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
    });
  } finally {
    await client.close();
  }
}

describe("repoRoot", () => {
  it("is the git top level for a folder inside a repo", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    expect(repoRoot(join(repo, "src"))).toBe(repo);
  });

  it("refuses a path that does not exist, or a file", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    expect(() => repoRoot(join(repo, "ap"))).toThrow(`No folder at ${join(repo, "ap")}.`);
    expect(() => repoRoot(join(repo, "src", "a.ts"))).toThrow(`${join(repo, "src", "a.ts")} is a file, not a folder.`);
  });
});

describe("the CLI with a mistyped repo path", () => {
  it.each([
    ["drift", "--strict"],
    ["checks"],
    ["affected"],
    ["run", "--", "echo", "hi"],
    ["note", "hello"],
    ["checks", "add", "x", "--lane", "unit", "--", "echo", "hi"],
    ["report"],
    ["new-run"],
  ])("va %s fails, names the path, and creates nothing", (...args) => {
    const root = tempDir();
    const typo = join(root, "ap");
    // --repo goes before any `--`, which starts the command a check runs.
    const dash = args.indexOf("--");
    const r = va(root, ...(dash === -1 ? [...args, "--repo", typo] : [...args.slice(0, dash), "--repo", typo, ...args.slice(dash)]));
    expect(r.code).toBe(2);
    expect(r.err).toContain(`No folder at ${typo}. Pass --repo <path to the repo>, or run va from inside it.`);
    expect(existsSync(typo)).toBe(false);
  });

  it("refuses a mistyped positional path for survey and plan --write", () => {
    const root = tempDir();
    const typo = join(root, "nope-typo");
    expect(va(root, "survey", typo).code).toBe(2);
    const plan = va(root, "plan", "--write", typo);
    expect(plan.code).toBe(2);
    expect(plan.err).toContain(`No folder at ${typo}.`);
    expect(existsSync(typo)).toBe(false);
  });

  it("refuses a file given as the repo", () => {
    const root = tempDir();
    writeFiles(root, { "notes.txt": "x\n" });
    const r = va(root, "survey", join(root, "notes.txt"));
    expect(r.code).toBe(2);
    expect(r.err).toContain("is a file, not a folder.");
  });
});

describe("the MCP tools with a mistyped repo path", () => {
  it("return an error and create nothing", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const typo = join(repo, "..", "ap-typo");
    await withServer(repo, async (call) => {
      for (const [tool, args] of [
        ["survey_repo", {}],
        ["plan_verification", { write: true }],
        ["run_check", { command: "true" }],
        ["record_note", { kind: "not-verified", text: "mobile" }],
        ["new_evidence_run", {}],
        ["verification_drift", {}],
      ] as const) {
        const r = await call(tool, { repo: typo, ...args });
        expect(r.isError, tool).toBe(true);
        expect(r.text).toContain(`No folder at ${join(repo, "..", "ap-typo")}. Pass the repository's absolute path as repo.`);
      }
    });
    expect(existsSync(typo)).toBe(false);
  });

  it("ask for repo when the server runs outside a git repository and none is given", async () => {
    const outside = tempDir();
    await withServer(outside, async (call) => {
      const r = await call("run_check", { command: "true" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(`The server runs in ${outside}, which is not in a git repository. Pass the repository's absolute path as repo.`);
      // doctor reports tools, so it needs no repository.
      expect((await call("doctor", {})).isError).toBe(false);
    });
    expect(existsSync(join(outside, ".verify"))).toBe(false);
  });

  it("treat an empty repo like a missing one, and refuse a relative path, so nothing lands in the server's folder", async () => {
    const outside = tempDir();
    await withServer(outside, async (call) => {
      const empty = await call("register_check", { repo: "", id: "unit", lane: "unit", command: "true" });
      expect(empty.isError).toBe(true);
      expect(empty.text).toContain(`The server runs in ${outside}, which is not in a git repository. Pass the repository's absolute path as repo.`);
      for (const repo of [".", "sub", "../x"]) {
        const r = await call("plan_verification", { repo, write: true });
        expect(r.isError, repo).toBe(true);
        expect(r.text).toContain(`repo must be an absolute path, not "${repo}"`);
      }
      // doctor needs no repository, so an empty repo means the server's folder there.
      expect((await call("doctor", { repo: "" })).isError).toBe(false);
    });
    expect(existsSync(join(outside, ".verify"))).toBe(false);
  });
});
