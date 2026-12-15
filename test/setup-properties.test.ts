import { afterAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { parse as parseToml } from "smol-toml";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME, type ClientId, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Setup edits configs people keep other servers, settings, and secrets in. These properties generate
// realistic existing configs, run setup and uninstall on them, and read the results with real parsers.

afterAll(cleanupTemp);

const RUNS = Number(process.env.VA_PROPERTY_RUNS) || 150;

/** Plain objects, so parsed TOML (null-prototype objects) and JSON compare by value. */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function home(): string {
  const h = tempDir("va-prop-");
  for (const d of [".claude", ".codex", ".cursor"]) mkdirSync(join(h, d), { recursive: true });
  return h;
}

const setup = (ctx: SetupContext, client: ClientId, force = false) => applyActions(ctx, planSetup(ctx, { clients: [client], skill: false, mcp: true, force }));
const uninstall = (ctx: SetupContext, client: ClientId) => applyActions(ctx, planUninstall(ctx, [client]));

/** An entry an older setup wrote with the npx launcher. Setup should replace it; uninstall should remove it. */
const OLD_OURS = { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] };

// ---------------------------------------------------------------------------------------------------
// Codex config.toml

type Line = { text: string; comment?: string };
type Table = { header: string[]; array?: boolean; lines: Line[]; headerComment?: string };
interface TomlDoc {
  root: Line[];
  tables: Table[];
  crlf: boolean;
  finalNewline: boolean;
  /** "none", setup's own older table, or a server the person named verifyanything. */
  ours: "none" | "old" | "foreign";
}

const comment = fc.tuple(fc.constantFrom("note", "keep me", "work servers", "do not edit", "[not a table]", "key = not a key"), fc.nat(9999)).map(([t, n]) => `# ${t} ${n}`);

const basicString = fc
  .string({ unit: fc.constantFrom("a", "z", " ", "é", "\\", '"', "\t", "#", "[", "]", "=", "'", "/"), maxLength: 12 })
  .map((s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\t/g, "\\t")}"`);
const literalString = fc.string({ unit: fc.constantFrom("a", "z", " ", "#", "[", '"', "\\", "="), maxLength: 12 }).map((s) => `'${s}'`);
// Lines a careless line scanner would take for headers, keys, or comments.
const trickyLine = fc.constantFrom("", "", "plain text", `[mcp_servers.${SERVER_NAME}]`, "[mcp_servers.aws]", "# not a comment", 'key = "not a key"', "  [nested]", "'''", "x = '''");
const multiBasic = fc.array(trickyLine, { maxLength: 5 }).map((lines) => `"""\n${lines.map((l) => l.replace(/"""/g, "")).join("\n")}\n"""`);
const multiLiteral = fc.array(trickyLine.filter((l) => !l.includes("'''")), { maxLength: 5 }).map((lines) => `'''\n${lines.join("\n")}\n'''`);
const scalar = fc.oneof(basicString, literalString, fc.integer({ min: -100000, max: 100000 }).map(String), fc.constantFrom("1.5", "-0.25", "3e2", "true", "false"));
const singleLineArray = fc.array(scalar, { maxLength: 4 }).map((xs) => `[${xs.join(", ")}]`);
// A multi-line array with comments and nested arrays whose lines start with "[".
const multiLineArray = fc
  .array(fc.oneof(scalar.map((s) => `  ${s},`), fc.array(basicString, { minLength: 1, maxLength: 2 }).map((xs) => `  [${xs.join(", ")}],`), comment.map((c) => `  ${c}`)), { minLength: 1, maxLength: 4 })
  .map((items) => `[\n${items.join("\n")}\n]`);
const inlineTable = fc.uniqueArray(fc.constantFrom("a", "b", "c", "TOKEN"), { minLength: 1, maxLength: 3 }).chain((keys) =>
  fc.tuple(...keys.map(() => scalar)).map((vals) => `{ ${keys.map((k, i) => `${k} = ${vals[i]}`).join(", ")} }`),
);
const value = fc.oneof(scalar, scalar, singleLineArray, multiLineArray, inlineTable, multiBasic, multiLiteral);

const keyText = (k: string): fc.Arbitrary<string> => fc.constantFrom(k, k, `"${k}"`);
const spacedEq = fc.constantFrom(" = ", "=", "  =  ");
const keyValues = (keys: string[]): fc.Arbitrary<Line[]> =>
  fc.uniqueArray(fc.constantFrom(...keys), { maxLength: 4 }).chain((ks) =>
    ks.length === 0
      ? fc.constant([])
      : fc.tuple(...ks.map((k) => fc.tuple(keyText(k), spacedEq, value, fc.option(comment, { nil: undefined }), fc.option(fc.oneof(comment, fc.constant("")), { nil: undefined })))).map((rows) =>
          rows.flatMap(([k, eq, v, trailing, before]) => {
            const out: Line[] = [];
            if (before !== undefined) out.push(before === "" ? { text: "" } : { text: before, comment: before });
            out.push({ text: `${k}${eq}${v}${trailing ? `  ${trailing}` : ""}`, comment: trailing });
            return out;
          }),
        ),
  );

const serverTable = (name: string): fc.Arbitrary<Table[]> =>
  fc.tuple(basicString, singleLineArray, fc.constantFrom("none", "inline", "subtable"), fc.option(comment, { nil: undefined })).map(([cmd, args, env, headerComment]) => {
    const lines: Line[] = [{ text: `command = ${cmd}` }, { text: `args = ${args}` }];
    if (env === "inline") lines.push({ text: 'env = { TOKEN = "secret" }' });
    const tables: Table[] = [{ header: ["mcp_servers", name], lines, headerComment }];
    if (env === "subtable") tables.push({ header: ["mcp_servers", name, "env"], lines: [{ text: 'TOKEN = "secret"' }] });
    return tables;
  });

const ourTable = (ours: TomlDoc["ours"]): Table[] =>
  ours === "old"
    ? [{ header: ["mcp_servers", SERVER_NAME], lines: [{ text: `command = "${OLD_OURS.command}"` }, { text: `args = ${JSON.stringify(OLD_OURS.args)}` }] }]
    : ours === "foreign"
      ? [{ header: ["mcp_servers", SERVER_NAME], lines: [{ text: 'command = "my-own-server"' }] }]
      : [];

const tomlDoc: fc.Arbitrary<TomlDoc> = fc
  .record({
    root: keyValues(["model", "approval_policy", "notify", "developer_instructions", "sandbox_mode"]),
    servers: fc.uniqueArray(fc.constantFrom("aws", "db", "github", "my-server"), { maxLength: 3 }).chain((names) => (names.length ? fc.tuple(...names.map(serverTable)) : fc.constant([] as Table[][]))),
    profiles: fc.uniqueArray(fc.constantFrom("fast", "deep"), { maxLength: 2 }).chain((names) =>
      names.length ? fc.tuple(...names.map((n) => keyValues(["model", "effort", "notes"]).map((lines): Table => ({ header: ["profiles", n], lines })))) : fc.constant([] as Table[]),
    ),
    plugins: fc.array(keyValues(["name", "path"]).map((lines): Table => ({ header: ["plugins"], array: true, lines })), { maxLength: 2 }),
    project: fc.option(keyValues(["trust_level"]).map((lines): Table => ({ header: ["projects", '"/home/me/my repo"'], lines })), { nil: undefined }),
    ours: fc.constantFrom<TomlDoc["ours"]>("none", "none", "old", "foreign"),
    oursAt: fc.nat(),
    crlf: fc.boolean(),
    finalNewline: fc.constantFrom(true, true, true, false),
  })
  .map(({ root, servers, profiles, plugins, project, ours, oursAt, crlf, finalNewline }) => {
    const tables: Table[] = [...servers.flat(), ...profiles, ...plugins, ...(project ? [project] : [])];
    tables.splice(oursAt % (tables.length + 1), 0, ...ourTable(ours));
    return { root, tables, crlf, finalNewline, ours };
  });

const headerStyle = fc.constantFrom("plain", "spaced", "quoted");

function renderHeader(t: Table, style: string): string {
  const parts = t.header.map((p, i) => (style === "quoted" && i === t.header.length - 1 && !p.startsWith('"') ? `"${p}"` : p));
  const inner = style === "spaced" ? ` ${parts.join(" . ")} ` : parts.join(".");
  const [open, close] = t.array ? ["[[", "]]"] : ["[", "]"];
  return `${open}${inner}${close}${t.headerComment ? `  ${t.headerComment}` : ""}`;
}

function renderToml(doc: TomlDoc, style: string): string {
  const out: string[] = doc.root.map((l) => l.text);
  for (const t of doc.tables) {
    if (out.length) out.push("");
    out.push(renderHeader(t, style), ...t.lines.map((l) => l.text));
  }
  let text = out.join("\n");
  if (text && doc.finalNewline) text += "\n";
  return doc.crlf ? text.replace(/\n/g, "\r\n") : text;
}

function commentsOf(doc: TomlDoc): string[] {
  return [...doc.root, ...doc.tables.flatMap((t) => [...t.lines, { text: "", comment: t.headerComment }])].flatMap((l) => (l.comment ? [l.comment] : []));
}

const validToml = fc.tuple(tomlDoc, headerStyle).filter(([doc, style]) => {
  try {
    parseToml(renderToml(doc, style));
    return true;
  } catch {
    return false;
  }
});

function codexEntry(ctx: SetupContext): Record<string, unknown> {
  return { command: ctx.launcher.command, args: ctx.launcher.args, startup_timeout_sec: 30, tool_timeout_sec: 1800 };
}

/** The parsed config without setup's server, and without an mcp_servers table that only held it. */
function withoutOurs(parsed: unknown): Record<string, unknown> {
  const p = plain(parsed) as Record<string, Record<string, unknown>>;
  if (p.mcp_servers) {
    delete p.mcp_servers[SERVER_NAME];
    if (Object.keys(p.mcp_servers).length === 0) delete p.mcp_servers;
  }
  return p;
}

describe("Codex config.toml, generated", () => {
  it("setup adds only its table, keeps every other value and comment, and uninstall gives the file back", () => {
    fc.assert(
      fc.property(validToml, ([doc, style]) => {
        const text = renderToml(doc, style);
        const before = parseToml(text);
        const h = home();
        const path = join(h, ".codex", "config.toml");
        writeFileSync(path, text);
        const ctx = makeContext({ home: h, launcher: "local" });

        const results = setup(ctx, "codex");
        if (doc.ours === "foreign") {
          expect(results[0]!.ok).toBe(false);
          expect(readFileSync(path, "utf8")).toBe(text);
          return;
        }
        expect(results.map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
        const written = readFileSync(path, "utf8");
        const after = parseToml(written);
        expect(plain((after.mcp_servers as Record<string, unknown>)[SERVER_NAME])).toEqual(codexEntry(ctx));
        expect(withoutOurs(after)).toEqual(withoutOurs(before));
        for (const c of commentsOf(doc)) expect(written).toContain(c);
        if (doc.crlf && text.includes("\r\n")) expect(written.replace(/\r\n/g, "")).not.toContain("\n");

        // Setup again with the same launcher changes nothing.
        setup(ctx, "codex");
        expect(readFileSync(path, "utf8")).toBe(written);

        expect(uninstall(ctx, "codex").every((r) => r.ok)).toBe(true);
        const back = readFileSync(path, "utf8");
        expect(withoutOurs(parseToml(back))).toEqual(withoutOurs(before));
        expect(plain(parseToml(back).mcp_servers ?? {})).not.toHaveProperty(SERVER_NAME);
        // A file setup found without its table comes back byte for byte, and the backup goes.
        if (doc.ours === "none") {
          expect(back).toBe(text);
          expect(existsSync(`${path}.va.backup`)).toBe(false);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("setup --force replaces a server the person named verifyanything and nothing else", () => {
    fc.assert(
      fc.property(
        validToml.filter(([doc]) => doc.ours === "foreign"),
        ([doc, style]) => {
          const text = renderToml(doc, style);
          const before = parseToml(text);
          const h = home();
          const path = join(h, ".codex", "config.toml");
          writeFileSync(path, text);
          const ctx = makeContext({ home: h, launcher: "local" });
          expect(setup(ctx, "codex", true).every((r) => r.ok)).toBe(true);
          const after = parseToml(readFileSync(path, "utf8"));
          expect(plain((after.mcp_servers as Record<string, unknown>)[SERVER_NAME])).toEqual(codexEntry(ctx));
          expect(withoutOurs(after)).toEqual(withoutOurs(before));
          expect(readFileSync(`${path}.va.backup`, "utf8")).toBe(text);
        },
      ),
      { numRuns: Math.ceil(RUNS / 3) },
    );
  });

  it("refuses forms of mcp_servers it cannot edit and leaves the file as it was", () => {
    const refused = fc.tuple(
      fc.constantFrom(
        'mcp_servers = { aws = { command = "aws" } }',
        `[mcp_servers]\n${SERVER_NAME} = { command = "mine" }`,
        `[mcp_servers]\naws = { command = "aws" }\n${SERVER_NAME}.command = "mine"`,
        `mcp_servers.${SERVER_NAME}.command = "mine"`,
        `[[mcp_servers]]\nname = "x"`,
      ),
      keyValues(["model", "notify"]),
      fc.boolean(),
    );
    fc.assert(
      fc.property(refused, ([form, root, crlf]) => {
        // Root keys first: a key after a table header would belong to that table.
        let text = [...root.map((l) => l.text), form].join("\n") + "\n";
        if (crlf) text = text.replace(/\n/g, "\r\n");
        parseToml(text);
        const h = home();
        const path = join(h, ".codex", "config.toml");
        writeFileSync(path, text);
        const ctx = makeContext({ home: h, launcher: "local" });
        const results = setup(ctx, "codex", true);
        expect(results[0]!.ok).toBe(false);
        expect(results[0]!.message).toMatch(/by hand/);
        expect(readFileSync(path, "utf8")).toBe(text);
      }),
      { numRuns: Math.ceil(RUNS / 3) },
    );
  });
});

// ---------------------------------------------------------------------------------------------------
// Claude Code ~/.claude.json and Cursor ~/.cursor/mcp.json

const jsonKey = fc.string({ minLength: 1, maxLength: 8 }).filter((k) => k !== "__proto__" && k !== "mcpServers");
const serverEntry = fc.record(
  {
    type: fc.constantFrom("stdio", "http"),
    command: fc.string({ maxLength: 10 }).filter((s) => !s.includes(SERVER_NAME)),
    args: fc.array(fc.string({ maxLength: 8 }).filter((s) => !s.includes(SERVER_NAME)), { maxLength: 3 }),
    env: fc.dictionary(fc.constantFrom("TOKEN", "HOME", "DEBUG"), fc.string({ maxLength: 8 })),
    url: fc.constant("https://example.com/mcp"),
  },
  { requiredKeys: ["command"] },
);
const jsonConfig = fc.record({
  other: fc.dictionary(jsonKey, fc.jsonValue({ maxDepth: 3 }), { maxKeys: 5 }),
  servers: fc.option(fc.dictionary(jsonKey.filter((k) => k !== SERVER_NAME), serverEntry, { maxKeys: 4 }), { nil: undefined }),
  ours: fc.constantFrom<"none" | "old" | "foreign">("none", "none", "old", "foreign"),
  serversFirst: fc.boolean(),
  indent: fc.constantFrom<string | number>(0, 2, 4, "\t"),
  crlf: fc.boolean(),
  finalNewline: fc.boolean(),
});

type JsonConfig = typeof jsonConfig extends fc.Arbitrary<infer T> ? T : never;

function buildJson(c: JsonConfig): Record<string, unknown> {
  let servers = c.servers;
  if (c.ours !== "none") servers = { ...(servers ?? {}), [SERVER_NAME]: c.ours === "old" ? OLD_OURS : { command: "my-own-server" } };
  const obj: Record<string, unknown> = c.serversFirst && servers ? { mcpServers: servers } : {};
  Object.assign(obj, c.other);
  if (servers && !c.serversFirst) obj.mcpServers = servers;
  return obj;
}

function renderJson(c: JsonConfig, obj: Record<string, unknown>): string {
  let text = JSON.stringify(obj, null, c.indent) + (c.finalNewline ? "\n" : "");
  if (c.crlf) text = text.replace(/\n/g, "\r\n");
  return text;
}

const JSON_CLIENTS: { id: ClientId; path: (h: string) => string; entry: (ctx: SetupContext) => unknown }[] = [
  { id: "claude-code", path: (h) => join(h, ".claude.json"), entry: (ctx) => ({ type: "stdio", command: ctx.launcher.command, args: ctx.launcher.args, env: {} }) },
  { id: "cursor", path: (h) => join(h, ".cursor", "mcp.json"), entry: (ctx) => ({ command: ctx.launcher.command, args: ctx.launcher.args }) },
];

function withoutOursJson(obj: unknown): Record<string, unknown> {
  const o = plain(obj) as Record<string, Record<string, unknown>>;
  if (o.mcpServers) delete o.mcpServers[SERVER_NAME];
  return o;
}

describe.each(JSON_CLIENTS)("$id JSON config, generated", ({ id, path: configPath, entry }) => {
  it("setup adds only its entry, uninstall leaves every other value, and the backup is the original", () => {
    fc.assert(
      fc.property(jsonConfig, (c) => {
        const before = buildJson(c);
        const text = renderJson(c, before);
        const h = home();
        const path = configPath(h);
        writeFileSync(path, text);
        const ctx = makeContext({ home: h, launcher: "local" });

        const results = setup(ctx, id);
        if (c.ours === "foreign") {
          expect(results[0]!.ok).toBe(false);
          expect(readFileSync(path, "utf8")).toBe(text);
          return;
        }
        expect(results.map((r) => r.ok)).toEqual([true]);
        const written = readFileSync(path, "utf8");
        const after = JSON.parse(written) as { mcpServers: Record<string, unknown> };
        expect(after.mcpServers[SERVER_NAME]).toEqual(entry(ctx));
        // Setup edits the text: the file keeps its line endings, and every key keeps its place.
        if (c.crlf && text.includes("\r\n")) expect(written.replace(/\r\n/g, "")).not.toContain("\n");
        expect(Object.keys(after)).toEqual(Object.keys(before).concat(before.mcpServers ? [] : ["mcpServers"]));
        const expected = withoutOursJson(before);
        expect(withoutOursJson(after)).toEqual({ ...expected, mcpServers: expected.mcpServers ?? {} });
        // The first backup is the person's file, byte for byte, and never one holding setup's entry.
        if (c.ours === "none") expect(readFileSync(`${path}.va.backup`, "utf8")).toBe(text);
        else expect(existsSync(`${path}.va.backup`)).toBe(false);

        setup(ctx, id);
        expect(readFileSync(path, "utf8")).toBe(written);

        expect(uninstall(ctx, id).every((r) => r.ok)).toBe(true);
        expect(withoutOursJson(JSON.parse(readFileSync(path, "utf8")))).toEqual(expected);
        expect((JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: object }).mcpServers ?? {}).not.toHaveProperty(SERVER_NAME);
        // A file setup found without its entry comes back byte for byte, and the backup goes.
        if (c.ours === "none") {
          expect(readFileSync(path, "utf8")).toBe(text);
          expect(existsSync(`${path}.va.backup`)).toBe(false);
        }
      }),
      { numRuns: RUNS },
    );
  });
});
