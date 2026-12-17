// Agents read tool results, and clients cut or drop a result past their output limit, so the agent may
// never see the answer. Every tool result stays short: long lists keep their first items and say how
// many more there are, and long text is cut with a note.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveRegistry } from "../src/core/checks.js";
import { recordArtifact } from "../src/core/evidence.js";
import { capResult, capText, createServer, RESULT_LIMIT } from "../src/mcp/server.js";
import { cleanupTemp, fakeGitHub, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  return (await callTool(name, args)).text;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    const r = await client.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
  } finally {
    await client.close();
    await server.close();
  }
}

describe("tool results", () => {
  it("stay under the limit and still parse when a list is long", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    // list_checks reads checks.json and nothing else, so the 400 checks go in with one write. Registering
    // them one at a time runs git for each and took over a minute on a busy machine.
    const checks = Array.from({ length: 400 }, (_, i) => ({ id: `check-${i}`, lane: "unit" as const, command: `npm test -- --grep "case number ${i} of a long suite"`, covers: [`src/feature-${i}/**`], proves: `case ${i} keeps working` }));
    saveRegistry(repo, { version: 1, checks });
    const text = await call("list_checks", { repo });
    expect(text.length).toBeLessThanOrEqual(RESULT_LIMIT);
    const r = JSON.parse(text) as { checks: unknown[]; cut?: string };
    expect(r.cut).toMatch(/cut to fit/);
    expect(r.checks.at(-1)).toMatch(/^\.\.\. and \d+ more$/);
  });

  // The person approves the plan they see. A plan cut to fit would hide artifacts that the fingerprint
  // still covers, so a plan too long to show carries no fingerprint at all.
  it("never cut a publish plan: one too long to show comes without a fingerprint and says how to see it all", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    fakeGitHub(repo);
    const dir = tempDir("va-shots-");
    // Long labels make the plan too long to show with 40 artifacts. Attaching 200 with short labels took
    // over 40 s on a busy machine.
    for (let i = 0; i < 40; i++) {
      const file = join(dir, `screenshot-of-a-long-feature-name-number-${i}.png`);
      writeFileSync(file, `png ${i}`);
      recordArtifact(repo, { path: file, label: `the checkout page after step ${i} of a long scripted walk through ${"every page of the store, ".repeat(50)}` });
    }
    const r = await callTool("publish_evidence", { repo });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("40 artifacts");
    expect(r.text).toContain("va publish");
    expect(r.text).not.toMatch(/fingerprint: "[0-9a-f]{12}"/);
    expect(r.text.length).toBeLessThanOrEqual(RESULT_LIMIT);
  }, 120_000);

  // va plan prints about 2,000 characters; the whole plan as JSON was about 16,000, all of it sent again
  // with every later call. The tool returns the lanes in short, and the full plan only when asked.
  it("keep plan_verification short unless detail is full", async () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "shop", scripts: { start: "node server.js", test: "node --test" }, dependencies: { express: "^5.1.0" } }),
      "server.js": "const app = require('express')();\napp.get('/', (q, s) => s.send('<button>Buy</button>'));\napp.listen(3000);\n",
      "src/cart.js": "export function total(items) { let t = 0; for (const i of items) t += i.price * i.qty; return Math.round(t * 100) / 100; }\n",
      "test/cart.test.js": "import test from 'node:test';\n",
    });
    const short = await callTool("plan_verification", { repo, write: true });
    expect(short.isError, short.text).toBe(false);
    expect(short.text.length).toBeLessThan(4_000);
    const plan = JSON.parse(short.text) as { lanes: Record<string, unknown>[]; rulesSection: string; next: string };
    expect(plan.lanes.map((l) => l.lane)).toContain("e2e");
    expect(plan.lanes.every((l) => !("steps" in l))).toBe(true);
    expect(plan.rulesSection).toMatch(/## Verification/);
    expect(plan.next).toMatch(/\.verify[\\/]PLAN\.md/);
    const full = await callTool("plan_verification", { repo, detail: "full" });
    const whole = JSON.parse(full.text) as { lanes: { steps: string[] }[] };
    expect(whole.lanes.some((l) => l.steps.length > 0)).toBe(true);
    expect(full.text.length).toBeGreaterThan(short.text.length * 2);
  });

  it("are left alone when they fit", () => {
    const value = { a: [1, 2, 3], b: "short" };
    expect(capResult(value)).toEqual(value);
  });

  it("cut long text and name the file that holds all of it", () => {
    const text = capText("x".repeat(RESULT_LIMIT * 2), "/repo/.verify/runs/r/REPORT.published.md");
    expect(text.length).toBeLessThanOrEqual(RESULT_LIMIT);
    expect(text).toMatch(/The full text is in \/repo\/\.verify\/runs\/r\/REPORT\.published\.md\.\]$/);
  });

  // An error names its next step last, such as "Run va restore, then rerun." after the list of files a
  // killed can-fail run left broken. Cut to fit, it keeps its start and that last step.
  it("keep an error under the limit, with its next step at the end", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = await callTool("run_check", { repo, checkId: `c${"x".repeat(RESULT_LIMIT * 2)}` });
    expect(r.isError).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(RESULT_LIMIT);
    expect(r.text).toMatch(/^No check "cxxx/);
    expect(r.text).toMatch(/characters cut here\. The va CLI prints the whole error\.\]/);
    expect(r.text).toMatch(/in \.verify\/checks\.json\. List checks with `va checks`\.$/);
  });

  it("cut long JSON text and say so", () => {
    const r = capResult({ tail: "x".repeat(RESULT_LIMIT * 2) }) as { tail: string; cut: string };
    expect(JSON.stringify(r, null, 1).length).toBeLessThanOrEqual(RESULT_LIMIT);
    expect(r.tail).toMatch(/\.\.\. \(\d+ more characters\)$/);
  });
});
