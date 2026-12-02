// The MCP prompts and server instructions are the short form of the verify-anything skill. They must
// follow its order (a green gate first when setting up; a fresh run, a close, and an approved plan when
// verifying a change) and name only tools the server has, or an agent calls a tool that does not exist.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/mcp/server.js";

let client: Client;
let close: () => Promise<void>;

beforeAll(async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  close = async () => {
    await client.close();
    await server.close();
  };
});
afterAll(() => close());

async function prompt(name: string, args: Record<string, string> = {}): Promise<string> {
  const res = await client.getPrompt({ name, arguments: args });
  return res.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
}

/** Where each step starts, by its number, so order can be compared. */
const at = (text: string, needle: string): number => {
  const i = text.indexOf(needle);
  expect(i, needle).toBeGreaterThanOrEqual(0);
  return i;
};

describe("MCP prompts and instructions", () => {
  it("name only tools the server registers", async () => {
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    const { prompts } = await client.listPrompts();
    const texts = [client.getInstructions() ?? "", ...(await Promise.all(prompts.map((p) => prompt(p.name, { base: "main", focus: "checkout" }))))];
    for (const full of texts) {
      // The CLI line names Node and the CLI by path, and a path may hold an underscore.
      const text = full.split(/\s+/).filter((w) => !/[\\/]/.test(w)).join(" ");
      for (const name of text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) expect(tools, `${name} in ${text.slice(0, 60)}`).toContain(name);
    }
  });

  it("set up a green gate first: verify.sh and one real drive before the plan and the deeper lanes", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toMatch(/\bdate\b/);
    expect(at(text, "./verify.sh")).toBeLessThan(at(text, "plan_verification"));
    expect(at(text, "real drive")).toBeLessThan(at(text, "plan_verification"));
    expect(at(text, "check_can_fail")).toBeLessThan(at(text, "plan_verification"));
    expect(text).toContain("close: true");
  });

  it("verify a change in a fresh run, close it, and publish only with the approved plan's fingerprint", async () => {
    const text = await prompt("verify_change", { base: "main" });
    expect(at(text, "new_evidence_run")).toBeLessThan(at(text, "run_affected_checks"));
    expect(at(text, "evidence_report")).toBeLessThan(at(text, "publish_evidence"));
    expect(text).toContain("close: true");
    expect(text).toMatch(/publish_evidence without confirm[^\n]*\n?[^\n]*confirm: true and that plan's fingerprint/);
  });
});
