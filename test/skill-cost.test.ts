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

const SKILL = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "SKILL.md"), "utf8");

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
  it("stays short enough to read on every turn: under 27,000 characters, with Verify a change and the evidence rules in references", () => {
    expect(SKILL.length).toBeLessThan(27_000);
    expect(SKILL).toContain("references/verify-change.md");
    expect(SKILL).toContain("references/evidence.md");
  });

  it("batches proofs and registrations in one shell command, and reads the plan's short summary", () => {
    const cheap = SKILL.slice(SKILL.indexOf("### Keep the run cheap"), SKILL.indexOf("| Need | MCP tool | CLI |"));
    expect(cheap).toMatch(/one shell command[^\n]*`va can-fail \.\.\. && va can-fail \.\.\.`/);
    expect(cheap).toMatch(/`va plan --write` prints a summary/);
    expect(cheap).toMatch(/Open a reference only when you start its lane/);
    expect(cheap).toMatch(/Wait for a batch in the foreground[^\n]*checked on costs a call per look/);
    // A pipe into tail exits with tail's status, so without pipefail a failing test reads as a pass.
    for (const line of cheap.split("\n").filter((l) => /\| tail\b|through `tail/.test(l))) expect(line, line).toMatch(/pipefail/);
    const deepen = SKILL.slice(SKILL.indexOf("### 4. Deepen"), SKILL.indexOf("1. **Every promise"));
    expect(deepen).toMatch(/^Run `va plan --write`/m);
    expect(deepen).not.toMatch(/Call `plan_verification`/);
  });

  it("the setup prompt asks for few tool calls, batched CLI proofs, and the plan's short summary", async () => {
    const text = await setupPrompt();
    expect(text).toMatch(/Keep tool calls few[^\n]*one shell command with the CLI/);
    expect(text).toMatch(/Run va plan --write with the CLI, which prints a short summary/);
  });
});
