// What made the skill costly. On the held-out apps, Codex with the tool made 20 to 51 tool calls a run
// against 4 to 22 without, and used 4.8 times the input tokens: each call resends the conversation, the
// skill was read in full, plan_verification returned about 16,000 characters of JSON, and every proof was
// its own MCP call. The skill and the setup prompt must steer agents away from each of these.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/mcp/server.js";

const SKILL = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "SKILL.md"), "utf8").replace(/\r\n/g, "\n");

async function setupPrompt(): Promise<string> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    const res = await client.getPrompt({ name: "set_up_verification", arguments: {} });
    return res.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
  } finally {
    await client.close();
    await server.close();
  }
}

describe("the skill keeps a run cheap", () => {
  it("stays short enough to read on every turn: under 14,500 characters, with Verify a change, promises, and evidence rules in references", () => {
    expect(SKILL.length).toBeLessThan(14_500);
    expect(SKILL).toContain("references/verify-change.md");
    expect(SKILL).toContain("references/evidence.md");
    expect(SKILL).toContain("references/promises.md");
  });

  it("batches proofs and registrations in one shell command, and reads the plan's short summary", () => {
    const cheapStart = SKILL.indexOf("### Keep the run cheap");
    const tableStart = SKILL.indexOf("| Need | CLI | MCP tool |");
    expect(cheapStart).toBeGreaterThan(-1);
    expect(tableStart).toBeGreaterThan(cheapStart);
    const cheap = SKILL.slice(cheapStart, tableStart);
    expect(cheap).toMatch(/one shell command[^\n]*`va can-fail \.\.\. && va can-fail \.\.\.`/);
    expect(cheap).toMatch(/`va plan --write` prints a summary/);
    expect(cheap).toMatch(/Open a reference only when you start its lane/);
    expect(cheap).toMatch(/Wait for a batch in the foreground[^\n]*checked on costs a call per look/);
    expect(cheap).toMatch(/va run --timeout/);
    // A pipe into tail exits with tail's status, so without pipefail a failing test reads as a pass.
    for (const line of cheap.split("\n").filter((l) => /\| tail\b|through `tail/.test(l))) expect(line, line).toMatch(/pipefail/);
    const deepenStart = SKILL.indexOf("### 4. Deepen");
    const promisesStart = SKILL.indexOf("1. **Every promise");
    expect(deepenStart).toBeGreaterThan(-1);
    expect(promisesStart).toBeGreaterThan(deepenStart);
    const deepen = SKILL.slice(deepenStart, promisesStart);
    expect(deepen).toMatch(/^Run `va plan --write`/m);
    expect(deepen).not.toMatch(/Call `plan_verification`/);
  });

  it("the setup prompt asks for few tool calls, batched CLI proofs, and the plan's short summary", async () => {
    const text = await setupPrompt();
    expect(text).toMatch(/Keep tool calls few[^\n]*one shell command with the CLI/);
    expect(text).toMatch(/Run va plan --write with the CLI, which prints a short summary/);
  });
});
