// The maintain_verification prompt is how an agent works through verification_drift. Each drift status
// needs its own next step. A prompt that only walks needs-review checks leaves unknown ones, which
// include syncs lost to a squash merge, and uncommitted ones, untouched.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { DriftItem } from "../src/core/checks.js";
import { createServer } from "../src/mcp/server.js";

async function maintainPrompt(): Promise<string> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    const res = await client.getPrompt({ name: "maintain_verification", arguments: {} });
    return res.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
  } finally {
    await client.close();
    await server.close();
  }
}

// Every status a drift item can have. Adding one to DriftItem without listing it here fails typecheck.
const STATUSES = { "in-sync": 1, "needs-review": 1, uncommitted: 1, unknown: 1 } satisfies Record<DriftItem["status"], 1>;

describe("maintain_verification prompt", () => {
  it("says what to do for every drift status and for a check never seen failing", async () => {
    const text = await maintainPrompt();
    for (const status of Object.keys(STATUSES)) expect(text, status).toContain(`${status}:`);
    expect(text).toContain("failFirst never:");
  });

  it("says to prove again a check whose only fail-first proof ran on older code", async () => {
    const text = await maintainPrompt();
    // DriftItem.failFirstOn is "older-code" when the covered code changed after the proof.
    const value: NonNullable<DriftItem["failFirstOn"]> = "older-code";
    expect(text).toContain(`failFirstOn ${value}:`);
    expect(text).toMatch(/failFirstOn older-code:[^\n]*check_can_fail/);
  });

  it("says how to handle each kind of unknown check", async () => {
    const text = await maintainPrompt();
    expect(text).toMatch(/no sync commit/i);
    expect(text).toMatch(/squash merge or rebase/);
    expect(text).toMatch(/match no file/);
    expect(text).toMatch(/not a git repository/i);
  });
});
