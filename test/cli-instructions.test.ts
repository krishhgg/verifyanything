// How an agent runs the va CLI when it needs it. npx run inside a repo reads that repo's .npmrc, which can
// name the registry, and so the code, that runs. The skill and the MCP server must point agents at code
// no repo can choose: the MCP tools, an installed va, the copy setup keeps (by full path), or npx started
// from the home folder.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createServer, shellPath } from "../src/mcp/server.js";

const SKILL = join(import.meta.dirname, "..", "skill", "verify-anything");

function markdown(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdown(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

/** Paragraphs and list items, so a sentence and the one that qualifies it are read together. */
function blocks(text: string): string[] {
  return text.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.) )/);
}

/** The server's instructions and every prompt's text, as an agent gets them. */
async function serverText(): Promise<{ instructions: string; prompts: string[] }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    const { prompts } = await client.listPrompts();
    const texts = await Promise.all(
      prompts.map(async (p) => (await client.getPrompt({ name: p.name, arguments: {} })).messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n")),
    );
    return { instructions: client.getInstructions() ?? "", prompts: texts };
  } finally {
    await client.close();
    await server.close();
  }
}

describe("running the va CLI", () => {
  it("the skill never tells an agent to run npx verifyanything except from the home folder", () => {
    const bad: string[] = [];
    for (const file of markdown(SKILL)) {
      for (const block of blocks(readFileSync(file, "utf8"))) {
        if (/npx\b[^\n]*verifyanything/.test(block) && !/home folder|Never run `npx verifyanything` inside a repo/.test(block)) bad.push(`${file}: ${block.trim().slice(0, 160)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("the skill names the copy setup keeps in each platform's data folder", () => {
    const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
    expect(text).toContain("~/.local/share/verifyanything/");
    expect(text).toContain("~/Library/Application Support/verifyanything/");
    expect(text).toContain("%LOCALAPPDATA%\\verifyanything\\");
    expect(text).toMatch(/Never run `npx verifyanything` inside a repo/);
  });

  it("the MCP server names its own CLI by absolute paths that exist, and warns against npx inside a repo", async () => {
    const { instructions, prompts } = await serverText();
    const command = `${shellPath(process.execPath)} ${shellPath(join(import.meta.dirname, "..", "dist", "cli.js"))}`;
    for (const text of [instructions, ...prompts.filter((p) => /\bva\b|CLI/.test(p))]) {
      const m = /run it as (.+) --repo <repo> <command>,/.exec(text);
      expect(m, `no CLI command in: ${text.slice(0, 120)}`).not.toBeNull();
      expect(m![1]).toBe(command);
      expect(text).toMatch(/never through npx inside a repo/i);
    }
    expect(existsSync(process.execPath) && existsSync(join(import.meta.dirname, "..", "dist", "cli.js"))).toBe(true);
    // A shell runs the command as written.
    if (process.platform !== "win32") {
      const r = spawnSync("sh", ["-c", `${command} --version`], { encoding: "utf8" });
      expect(r.stdout.trim(), r.stderr).toBe(JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version);
    }
  });

  it.skipIf(process.platform === "win32")("quotes a path so a shell reads it back as it is: spaces, an apostrophe, $, and backticks", () => {
    for (const path of ["/usr/bin/node", "/Users/ada/Library/Application Support/verifyanything/0.1.0/dist/cli.js", "/home/Ada's/x", "/tmp/$HOME/`id`/x", "/tmp/a\\b \"c\""]) {
      const r = spawnSync("sh", ["-c", `printf %s ${shellPath(path)}`], { encoding: "utf8" });
      expect(r.stdout, path).toBe(path);
    }
    expect(shellPath("C:\\Program Files\\nodejs\\node.exe", "win32")).toBe('"C:\\Program Files\\nodejs\\node.exe"');
  });
});
