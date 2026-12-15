import { afterAll, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { checked, removeServer, setServer } from "../src/setup/jsonEdit.js";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME, type ClientId } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Setup edits JSON configs as text: it adds its entry and takes it out again, and leaves every other
// byte alone. Comments, key order, indentation, line endings, and number spelling all survive.

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-json-");
  for (const d of [".claude", ".cursor"]) mkdirSync(join(h, d), { recursive: true });
  return h;
}

const PATHS: Record<"claude-code" | "cursor", (h: string) => string> = {
  "claude-code": (h) => join(h, ".claude.json"),
  cursor: (h) => join(h, ".cursor", "mcp.json"),
};

function roundTrip(client: "claude-code" | "cursor", text: string): { written: string; back: string } {
  const h = home();
  const path = PATHS[client](h);
  writeFileSync(path, text);
  const ctx = makeContext({ home: h, launcher: "local" });
  const setup = applyActions(ctx, planSetup(ctx, { clients: [client as ClientId], skill: false, mcp: true }));
  expect(setup.map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
  const written = readFileSync(path, "utf8");
  expect(applyActions(ctx, planUninstall(ctx, [client])).every((r) => r.ok)).toBe(true);
  return { written, back: readFileSync(path, "utf8") };
}

describe("setup edits JSON configs as text", () => {
  it("keeps comments, key order, and a four-space layout, and uninstall gives the text back", () => {
    const text = [
      "{",
      "    // Servers I use at work.",
      '    "mcpServers": {',
      '        "other": { "command": "x", "args": [] } // keep on one line',
      "    },",
      '    "zeta": 1,',
      '    "alpha": 2',
      "}",
      "",
    ].join("\n");
    const { written, back } = roundTrip("cursor", text);
    expect(written).toContain("    // Servers I use at work.\n");
    expect(written).toContain('        "other": { "command": "x", "args": [] }, // keep on one line\n');
    expect(written).toContain(`        "${SERVER_NAME}": {\n            "command": `);
    expect(written.indexOf('"zeta"')).toBeLessThan(written.indexOf('"alpha"'));
    expect((parseJsonc(written) as { mcpServers: Record<string, unknown> }).mcpServers[SERVER_NAME]).toBeDefined();
    expect(back).toBe(text);
  });

  it("keeps a one-line config on one line", () => {
    const text = '{ "mcpServers": { "other": { "command": "x" } } }\n';
    const { written, back } = roundTrip("cursor", text);
    expect(written.split("\n")).toHaveLength(2);
    expect(written.startsWith('{ "mcpServers": { "other": { "command": "x" }, ')).toBe(true);
    expect(back).toBe(text);
  });

  it("keeps tabs and CRLF line endings", () => {
    const text = '{\r\n\t"numStartups": 4,\r\n\t"mcpServers": {\r\n\t\t"other": {\r\n\t\t\t"command": "x"\r\n\t\t}\r\n\t}\r\n}\r\n';
    const { written, back } = roundTrip("claude-code", text);
    expect(written.replace(/\r\n/g, "")).not.toContain("\n");
    expect(written).toContain(`\t\t"${SERVER_NAME}": {\r\n\t\t\t"type": "stdio",\r\n`);
    expect(back).toBe(text);
  });

  it("keeps integers above 2^53 exactly as written", () => {
    const text = '{\n  "userId": 12345678901234567890,\n  "ratio": 1.10,\n  "mcpServers": {}\n}\n';
    const { written, back } = roundTrip("claude-code", text);
    expect(written).toContain('"userId": 12345678901234567890,');
    expect(written).toContain('"ratio": 1.10,');
    expect(back).toBe(text);
  });

  it("refuses a file that names mcpServers or its own server twice, and leaves it as it was", () => {
    for (const text of [
      '{"mcpServers": {"a": {"command": "a"}}, "mcpServers": {"b": {"command": "b"}}}',
      `{"mcpServers": {"${SERVER_NAME}": {"command": "mine"}, "${SERVER_NAME}": {"command": "npx", "args": ["-y", "verifyanything@latest", "mcp"]}}}`,
    ]) {
      const h = home();
      const path = PATHS.cursor(h);
      writeFileSync(path, text);
      const ctx = makeContext({ home: h, launcher: "local" });
      const [result] = applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }));
      expect(result!.ok).toBe(false);
      expect(result!.message).toMatch(/more than once/);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });

  it.skipIf(process.platform === "win32")("writes through a symlink whose target does not exist yet, and keeps the link", () => {
    const h = home();
    const target = join(h, "dotfiles", "cursor-mcp.json");
    mkdirSync(join(h, "dotfiles"));
    const link = PATHS.cursor(h);
    symlinkSync(target, link);
    const ctx = makeContext({ home: h, launcher: "local" });

    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(existsSync(target)).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8")).mcpServers[SERVER_NAME].args.at(-1)).toBe("mcp");
  });

  it.skipIf(process.platform === "win32")("reads a relative config link from the folder it really sits in, when that folder is itself a link", () => {
    // ~/.cursor -> dotfiles/cursor, and dotfiles/cursor/mcp.json -> ../shared.json. The system reads
    // dotfiles/shared.json; ~/shared.json is an unrelated file setup must not touch.
    for (const existing of [true, false]) {
      const h = home();
      const dot = join(h, "dotfiles", "cursor");
      mkdirSync(dot, { recursive: true });
      rmSync(join(h, ".cursor"), { recursive: true });
      symlinkSync(dot, join(h, ".cursor"));
      symlinkSync("../shared.json", join(dot, "mcp.json"));
      const shared = join(h, "dotfiles", "shared.json");
      if (existing) writeFileSync(shared, '{"theme":"dark"}\n');
      writeFileSync(join(h, "shared.json"), "not a config\n");
      const ctx = makeContext({ home: h, launcher: "local" });

      expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
      expect(readFileSync(join(h, "shared.json"), "utf8")).toBe("not a config\n");
      expect(JSON.parse(readFileSync(shared, "utf8")).mcpServers).toHaveProperty(SERVER_NAME);
      expect(lstatSync(join(dot, "mcp.json")).isSymbolicLink()).toBe(true);
    }
  });

  it("writes an edit only when its text parses back to the old value with only setup's change", () => {
    const add = (v: Record<string, unknown>) => {
      v.mcpServers = { verifyanything: { command: "va" } };
    };
    expect(checked('{"a": 1}', '{"a": 1, "mcpServers": {"verifyanything": {"command": "va"}}}', add)).toContain("verifyanything");
    // Text that no longer parses, or that changed another value, is refused.
    expect(() => checked('{"a": 1}', '{"a": 1, "mcpServers": {"verifyanything": {"command": "va"}}', add)).toThrow(/left the file as it was/);
    expect(() => checked('{"a": 1}', '{"a": 2, "mcpServers": {"verifyanything": {"command": "va"}}}', add)).toThrow(/left the file as it was/);
  });

  it("never leaves a config it cannot read: a line comment does not swallow the braces after the entry", () => {
    const text = '{ "mcpServers": { // keep\n  "verifyanything": {"command":"verifyanything"}} }\n';
    const out = removeServer(text, "mcpServers", "verifyanything");
    const errors: ParseError[] = [];
    expect(parseJsonc(out, errors, { allowTrailingComma: true })).toEqual({ mcpServers: {} });
    expect(errors).toEqual([]);
    expect(out).toContain("// keep");
  });
});

// ---------------------------------------------------------------------------------------------
// Generated layouts: any whitespace, comments, and trailing commas between tokens.

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Renders `value` with the gaps the generator picked, so one value comes out in many layouts. */
function layout(value: Json, gaps: string[], trailing: boolean): string {
  let i = 0;
  const gap = (): string => gaps[i++ % gaps.length]!;
  const go = (v: Json): string => {
    if (Array.isArray(v)) return v.length ? `[${gap()}${v.map(go).join(`,${gap()}`)}${trailing ? "," : ""}${gap()}]` : `[${gap()}]`;
    if (v && typeof v === "object") {
      const keys = Object.keys(v);
      return keys.length ? `{${gap()}${keys.map((k) => `${JSON.stringify(k)}${gap()}:${gap()}${go(v[k]!)}`).join(`,${gap()}`)}${trailing ? "," : ""}${gap()}}` : `{${gap()}}`;
    }
    return JSON.stringify(v);
  };
  return go(value);
}

const GAPS = ["", "", " ", "\n", "\n  ", "\n    ", "\n\t", "\r\n  ", " /* c */ ", " // note\n  ", "\n  // own line\n  "];
const key = fc.string({ minLength: 1, maxLength: 6 }).filter((k) => k !== "__proto__" && k !== "mcpServers" && k !== SERVER_NAME);
// A parsed "__proto__" key sets the prototype instead of a property, so values compare unequal.
const jsonValue = fc.jsonValue({ maxDepth: 2 }).filter((v) => !JSON.stringify(v).includes('"__proto__"')) as fc.Arbitrary<Json>;
const doc = fc.record({
  before: fc.dictionary(key, jsonValue, { maxKeys: 3 }),
  servers: fc.option(fc.dictionary(key, fc.record({ command: fc.string({ maxLength: 5 }), args: fc.array(fc.string({ maxLength: 4 }), { maxLength: 2 }) }) as fc.Arbitrary<Json>, { maxKeys: 3 }), { nil: undefined }),
  after: fc.dictionary(key, jsonValue, { maxKeys: 2 }),
  gaps: fc.array(fc.constantFrom(...GAPS), { minLength: 1, maxLength: 12 }),
  trailing: fc.boolean(),
});
const ENTRY = { command: "/usr/bin/node", args: ["/opt/va/dist/cli.js", "mcp"] };
const OTHER_ENTRY = { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] };

describe("JSON text edits, generated layouts", () => {
  it("add only setup's entry, keep valid JSON valid, and undo exactly", () => {
    fc.assert(
      fc.property(doc, ({ before, servers, after, gaps, trailing }) => {
        // Through JSON once, so -0 compares as the 0 it is written as.
        const value = JSON.parse(JSON.stringify({ ...before, ...(servers ? { mcpServers: servers } : {}), ...after })) as Record<string, Json>;
        const text = layout(value, gaps, trailing);
        const strict = !trailing && !gaps.some((g) => g.includes("/"));
        const added = setServer(text, "mcpServers", SERVER_NAME, ENTRY);

        // Every value survives, setup's entry is in place, and key order is kept.
        const parsed = parseJsonc(added) as Record<string, Json>;
        expect(parsed).toEqual({ ...value, mcpServers: { ...(servers ?? {}), [SERVER_NAME]: ENTRY } });
        expect(Object.keys(parsed)).toEqual(Object.keys(value).concat(servers ? [] : ["mcpServers"]));
        if (strict) expect(() => JSON.parse(added)).not.toThrow();

        // A launcher change gives the same text as setting the new entry in the first place.
        expect(setServer(setServer(text, "mcpServers", SERVER_NAME, OTHER_ENTRY), "mcpServers", SERVER_NAME, ENTRY)).toBe(added);

        // Taking the entry out again gives back the person's text, byte for byte, when the servers
        // object was theirs. An empty one written with inner whitespace comes back as {}.
        const removed = removeServer(added, "mcpServers", SERVER_NAME);
        expect(parseJsonc(removed)).toEqual({ ...value, mcpServers: servers ?? {} });
        if (strict) expect(() => JSON.parse(removed)).not.toThrow();
        if (servers && (Object.keys(servers).length > 0 || !/"mcpServers"[^{]*\{\s+\}/.test(text))) expect(removed).toBe(text);
      }),
      { numRuns: Number(process.env.VA_PROPERTY_RUNS) || 300 },
    );
  });
});
