// va plan --write and plan_verification with write: true save .verify/PLAN.md and .verify/plan.json, which the
// repo commits. They must hold nothing tied to one machine, and must never write outside the repo.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

afterAll(cleanupTemp);

function va(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("va plan --write", () => {
  it("saves a plan.json with no absolute path in it", () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "p", scripts: { test: "node --test" } }), "test/a.test.js": "require('node:test')('a', () => {});\n" });
    expect(va(repo, "plan", "--write").code).toBe(0);
    const text = readFileSync(join(repo, ".verify", "plan.json"), "utf8");
    expect(text).not.toContain(repo);
    expect(JSON.parse(text)).not.toHaveProperty("repo");
    expect(JSON.parse(text).name).toBe("p");
  });
});

/** A repo whose commit holds `link` -> `target`, cloned so the link arrives the way a pull would bring it. */
function cloneWithLink(link: string, target: string): { clone: string; outside: string } {
  const top = tempDir("va-link-");
  const outside = join(top, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, ".bashrc"), "export IMPORTANT=1\n");
  const repo = join(top, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "index.js"), "console.log(1);\n");
  if (link.startsWith(".verify/")) mkdirSync(join(repo, ".verify"));
  symlinkSync(target, join(repo, link));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const clone = join(top, "clone");
  git(top, "clone", "-q", repo, clone);
  return { clone, outside };
}

describe.skipIf(process.platform === "win32")("va plan --write and links committed in the repo", () => {
  it("replaces a PLAN.md link instead of writing through it", () => {
    const { clone, outside } = cloneWithLink(".verify/PLAN.md", "../../outside/.bashrc");
    expect(va(clone, "plan", "--write").code).toBe(0);
    expect(readFileSync(join(outside, ".bashrc"), "utf8")).toBe("export IMPORTANT=1\n");
    expect(lstatSync(join(clone, ".verify", "PLAN.md")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(clone, ".verify", "PLAN.md"), "utf8")).toMatch(/^# Verification plan for clone/);
  });

  it("refuses when .verify itself is a link, and writes nothing outside the repo", () => {
    const { clone, outside } = cloneWithLink(".verify", "../outside");
    const r = va(clone, "plan", "--write");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/\.verify is a symbolic link/);
    expect(readdirSync(outside)).toEqual([".bashrc"]);
  });

  it("refuses over MCP too", async () => {
    const { clone, outside } = cloneWithLink(".verify", "../outside");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: clone, stderr: "ignore" }));
    try {
      const res = await client.callTool({ name: "plan_verification", arguments: { write: true } });
      expect(res.isError).toBe(true);
      expect((res.content as { text: string }[])[0]!.text).toMatch(/\.verify is a symbolic link/);
    } finally {
      await client.close();
    }
    expect(readdirSync(outside)).toEqual([".bashrc"]);
    expect(existsSync(join(outside, "PLAN.md"))).toBe(false);
  });
});
