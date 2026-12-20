// The set_up_verification and verify_change prompts are what an agent follows when the person starts from
// the MCP client instead of the skill. They must ask for the promise table, and point at the on-screen
// helper by a path the agent can copy from, since an agent without the skill has no other way to find it.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/mcp/server.js";

async function prompt(name: string, args: Record<string, string> = {}): Promise<string> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    const res = await client.getPrompt({ name, arguments: args });
    return res.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
  } finally {
    await client.close();
    await server.close();
  }
}

describe("set_up_verification prompt", () => {
  it("asks for the promise table, with the check and assertion for each promise or not covered", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toContain(".verify/PROMISES.md");
    expect(text).toContain("not covered");
    expect(text).toMatch(/evidence_report.*not covered/s);
  });

  it("names the on-screen helper by an absolute path that exists", async () => {
    const text = await prompt("set_up_verification");
    const path = /(\S+onscreen\.mjs)/.exec(text)?.[1];
    expect(path, "the prompt names no onscreen.mjs").toBeDefined();
    expect(isAbsolute(path!), path).toBe(true);
    expect(existsSync(path!), `${path} does not exist`).toBe(true);
    expect(text).toMatch(/expectOnScreen/);
  });

  it("asks for a break per promise row that tells the promised rule from a plausible wrong one", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toMatch(/Each row gets its own break[^\n]*wrong rule[^\n]*not only the README's example[^\n]*check_can_fail with the wrong rule planted/);
    expect(text).toMatch(/every row with an assertion names the break that proved it/);
  });

  it("asks for numbers computed by the test and a restart that makes a new item", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toMatch(/value the test computes/);
    expect(text).toMatch(/restart/i);
    expect(text).toMatch(/id is new/);
  });

  it("scopes the first promise pass to top 3 to 5 promises and wires repeat, againstRef, va formal, bounds, and fresh evidence reruns", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toMatch(/top 3 to 5 user-facing promises/);
    expect(text).toMatch(/run_check using repeat \(va run --check <id> --repeat 5\)/);
    expect(text).toMatch(/check_determinism[^\n]*againstRef/);
    expect(text).toMatch(/va formal[^\n]*repo-owned TLC command[^\n]*bounds/);
    expect(text).toMatch(/after the last edit to tests or verify\.sh rerun affected checks[^\n]*run_affected_checks and check_can_fail/);
  });
});

describe("set_up_verification prompt, the gate without va", () => {
  it("asks for a verify.sh that calls each check's own command, never va", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toMatch(/verify\.sh[^\n]*own command, never va/);
  });

  it("points at the repro wrapper by an absolute path to a skill that holds it", async () => {
    const text = await prompt("set_up_verification");
    const path = /repro wrapper in (\S+SKILL\.md)/.exec(text)?.[1];
    expect(path, "the prompt names no SKILL.md for the repro wrapper").toBeDefined();
    expect(isAbsolute(path!), path).toBe(true);
    const step = readFileSync(path!, "utf8").split("### 5. ")[1]?.split("### 6. ")[0];
    expect(step).toMatch(/^repro\(\) \($/m);
    expect(step).toContain("repro leap-1900");
  });
});

describe("set_up_verification prompt, the fast path's drives", () => {
  it("drives a web UI in a real browser with the on-screen helper before the plan and the deeper lanes", async () => {
    const text = await prompt("set_up_verification");
    const fast = text.slice(text.indexOf("2. Fast path"), text.indexOf("3. "));
    expect(fast).toMatch(/web UI, the drive is a real browser drive[^\n]*expectOnScreen and pressOnScreen from \S+onscreen\.mjs/);
    expect(fast).toMatch(/an HTTP drive alone does not finish the fast path/);
  });

  it("drives a package users install through the installed copy, and points at the recipes by a path that exists", async () => {
    const text = await prompt("set_up_verification");
    expect(text).toMatch(/If users install it[^\n]*packs it, installs it into a fresh prefix or venv, and runs the installed command/);
    const path = /"Installed the way users get it" in (\S+e2e\.md)/.exec(text)?.[1];
    expect(path, "the prompt names no e2e.md for the install recipes").toBeDefined();
    expect(isAbsolute(path!), path).toBe(true);
    expect(readFileSync(path!, "utf8")).toContain("### Installed the way users get it");
  });
});

describe("verify_change prompt", () => {
  it("keeps the promise table in step with the change and covers repeat, againstRef, and diff audit", async () => {
    const text = await prompt("verify_change", { base: "main" });
    expect(text).toContain(".verify/PROMISES.md");
    expect(text).toMatch(/prove the row again with its break/);
    expect(text).toMatch(/run_check using repeat/);
    expect(text).toMatch(/check_determinism using againstRef/);
    expect(text).toMatch(/lists detected test files and substantive check changes in the diff/);
  });
});
