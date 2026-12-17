// An agent cancels a tool call (Esc sends notifications/cancelled), or its client exits. The command the
// call started must stop, nothing must be recorded as evidence for it, and can-fail must put files back.
import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** A command that writes <dir>/started, waits, then writes <dir>/finished. */
function slow(dir: string, ms = 4000): string {
  writeFileSync(join(dir, "slow.cjs"), `const fs = require("node:fs"), path = require("node:path");
fs.writeFileSync(path.join(process.argv[2], "started"), "");
setTimeout(() => fs.writeFileSync(path.join(process.argv[2], "finished"), ""), ${ms});`);
  return `node "${join(dir, "slow.cjs")}" "${dir}"`;
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Every entry recorded in the repo's evidence runs. */
function entries(repo: string): { type: string }[] {
  const runs = join(repo, ".verify", "runs");
  if (!existsSync(runs)) return [];
  return readdirSync(runs, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => {
      const dir = join(runs, d.name, "entries");
      return existsSync(dir) ? readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as { type: string }) : [];
    });
}

async function connect(repo: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
  return client;
}

/** Calls a tool and cancels the call once `when` holds. */
async function cancelWhen(client: Client, name: string, args: Record<string, unknown>, when: () => boolean): Promise<void> {
  const ac = new AbortController();
  const call = client.callTool({ name, arguments: args }, undefined, { signal: ac.signal }).catch((e: Error) => e);
  await until(when);
  ac.abort("cancelled by the person");
  expect(await call).toBeInstanceOf(Error);
}

describe("a cancelled tool call", () => {
  it("run_check stops the command and records nothing", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-slow-");
    const client = await connect(repo);
    try {
      await cancelWhen(client, "run_check", { command: slow(dir), name: "e2e" }, () => existsSync(join(dir, "started")));
      await pause(5000);
      expect(existsSync(join(dir, "finished"))).toBe(false);
      expect(entries(repo).filter((e) => e.type === "check")).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("run_affected_checks stops the check it is running and starts no other", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-slow-");
    const client = await connect(repo);
    try {
      await client.callTool({ name: "register_check", arguments: { id: "first", lane: "e2e", command: slow(dir) } });
      await client.callTool({ name: "register_check", arguments: { id: "second", lane: "unit", command: `node -e "require('fs').writeFileSync('second-ran', '')"` } });
      await cancelWhen(client, "run_affected_checks", {}, () => existsSync(join(dir, "started")));
      await pause(5000);
      expect(existsSync(join(dir, "finished"))).toBe(false);
      expect(existsSync(join(repo, "second-ran"))).toBe(false);
      expect(entries(repo).filter((e) => e.type === "check")).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("check_determinism stops its runs and records nothing", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-slow-");
    const client = await connect(repo);
    try {
      await cancelWhen(client, "check_determinism", { commands: [slow(dir)], times: 2 }, () => existsSync(join(dir, "started")));
      await pause(5000);
      expect(existsSync(join(dir, "finished"))).toBe(false);
      expect(entries(repo)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("check_can_fail stops the broken run and puts the file back at once", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const dir = tempDir("va-slow-");
    // Passes at once on the unbroken file, and hangs on the broken one.
    writeFileSync(join(dir, "gate.cjs"), `const fs = require("node:fs"), path = require("node:path");
if (!fs.readFileSync("a.txt", "utf8").includes("BROKEN")) process.exit(0);
fs.writeFileSync(path.join(process.argv[2], "broken"), "");
setTimeout(() => process.exit(1), 60000);`);
    const client = await connect(repo);
    try {
      const started = Date.now();
      await cancelWhen(
        client,
        "check_can_fail",
        { command: `node "${join(dir, "gate.cjs")}" "${dir}"`, edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] },
        () => existsSync(join(dir, "broken")),
      );
      await until(() => readFileSync(join(repo, "a.txt"), "utf8") === "a original\n", 15_000);
      expect(Date.now() - started).toBeLessThan(30_000);
      // The lock is released, so checks run again.
      await pause(1000);
      const after = await client.callTool({ name: "run_check", arguments: { command: "node -e 0" } });
      expect(after.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("a cancelled publish_evidence", () => {
  it("stops git push, pushes nothing, and other calls are answered while it runs", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const dir = tempDir("va-push-");
    // For the push itself, the fake ssh says it started and waits for a go file before it talks to the
    // remote, so the push stays in flight until the test lets it go.
    const shDir = dir.replace(/\\/g, "/");
    const bare = fakeGitHub(repo, {
      ssh: `for a; do last="$a"; done\ncase "$last" in git-receive-pack*) (cat /proc/$$/winpid 2>/dev/null || echo $$) > "${shDir}/ssh.pid"; touch "${shDir}/started"; n=0; while [ ! -f "${shDir}/go" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done;; esac\ncd "$(dirname "$0")" && exec sh -c "$(printf %s "$last" | sed 's/^git-/git /')"\n`,
    });
    const client = await connect(repo);
    try {
      await client.callTool({ name: "record_note", arguments: { kind: "note", text: "hello" } });
      const plan = JSON.parse((await client.callTool({ name: "publish_evidence", arguments: {} }) as { content: { text: string }[] }).content[0]!.text).plan;
      const ac = new AbortController();
      const call = client.callTool({ name: "publish_evidence", arguments: { confirm: true, fingerprint: plan.fingerprint } }, undefined, { signal: ac.signal }).catch((e: Error) => e);
      await until(() => existsSync(join(dir, "started")));
      // The push cannot finish before the go file exists, so an answer here shows the server is not blocked by it.
      await client.callTool({ name: "list_checks", arguments: {} });
      const pid = Number(readFileSync(join(dir, "ssh.pid"), "utf8"));
      ac.abort("cancelled by the person");
      expect(await call).toBeInstanceOf(Error);
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      writeFileSync(join(dir, "go"), "");
      expect(git(bare, "for-each-ref")).toBe("");
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("a client that goes away", () => {
  it("stops the running command, and the server exits", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-slow-");
    const server = spawn(process.execPath, [CLI, "mcp"], { cwd: repo, stdio: ["pipe", "pipe", "ignore"] });
    const exited = new Promise<number | null>((done) => server.on("exit", (code) => done(code)));
    const send = (m: unknown): boolean => server.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_check", arguments: { command: slow(dir, 8000) } } });
    await until(() => existsSync(join(dir, "started")));
    server.stdin.end();
    const code = await Promise.race([exited, pause(5000).then(() => "still running")]);
    expect(code).not.toBe("still running");
    await pause(4000);
    expect(existsSync(join(dir, "finished"))).toBe(false);
    expect(entries(repo).filter((e) => e.type === "check")).toEqual([]);
  }, 30_000);
});
