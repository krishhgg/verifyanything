import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { parse as parseToml } from "smol-toml";
import { applyActions, clientStatus, makeContext, parseTomlEntry, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, OTHER_LAUNCHER, otherContext, tempDir } from "./helpers.js";

// A TOML formatter such as taplo wraps a long args array across lines and adds a trailing comma, and a
// person may write 'literal' strings. Codex reads all of them the same, so setup must too: its own
// entry stays its own however the command and args are spelled.

afterAll(cleanupTemp);

function codexHome(launcher: "local" | "other" = "local"): { path: string; ctx: ReturnType<typeof makeContext> } {
  const h = tempDir("va-codex-values-");
  mkdirSync(join(h, ".codex"), { recursive: true });
  return { path: join(h, ".codex", "config.toml"), ctx: launcher === "other" ? otherContext(h) : makeContext({ home: h, launcher }) };
}

const setup = (ctx: ReturnType<typeof makeContext>) => applyActions(ctx, planSetup(ctx, { clients: ["codex"], skill: false, mcp: true }));
const codex = (ctx: ReturnType<typeof makeContext>) => clientStatus(ctx).find((s) => s.id === "codex")!;

/** What taplo does to setup's args line: one value per line and a trailing comma. */
const wrap = (text: string): string => text.replace(/^args = \[(.*)\]$/m, (_, inner: string) => `args = [\n${inner.split(",").map((v) => `  ${v},`).join("\n")}\n]`);

describe("Codex values setup reads", () => {
  it.each(["local", "other"] as const)("knows its own %s entry after a formatter wraps the args array", (launcher) => {
    const { path, ctx } = codexHome(launcher);
    writeFileSync(path, 'model = "gpt-5"\n');
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    const wrapped = wrap(readFileSync(path, "utf8"));
    expect(wrapped).toMatch(/args = \[\n( {2}".*",\n)+\]/);
    writeFileSync(path, wrapped);

    expect(codex(ctx).registration).toBe("ours");
    const plan = planSetup(ctx, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.upToDate).toBe(true);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(path, "utf8")).toBe(wrapped);

    expect(applyActions(ctx, planUninstall(ctx, ["codex"])).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(path, "utf8")).toBe('model = "gpt-5"\n');
  });

  it("updates a wrapped args array in place when the launcher changes", () => {
    const { path, ctx } = codexHome("local");
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    writeFileSync(path, wrap(readFileSync(path, "utf8")) + `\n[mcp_servers.${SERVER_NAME}.env]\nTOKEN = "t"\n`);
    const other = otherContext(ctx.home);
    expect(applyActions(other, planSetup(other, { clients: ["codex"], skill: false, mcp: true })).map((r) => r.ok)).toEqual([true]);
    const server = (parseToml(readFileSync(path, "utf8")) as { mcp_servers: Record<string, Record<string, unknown>> }).mcp_servers[SERVER_NAME];
    expect(server).toMatchObject({ command: OTHER_LAUNCHER.command, args: OTHER_LAUNCHER.args, env: { TOKEN: "t" } });
  });

  it.each([
    ["a trailing comma", 'args = ["/opt/verifyanything/dist/cli.js", "mcp",]'],
    ["literal strings", "args = ['/opt/verifyanything/dist/cli.js', 'mcp']"],
    ["comments inside the array", 'args = [ # how it starts\n  "/opt/verifyanything/dist/cli.js", # the script\n  "mcp" # stdio\n] # end'],
  ])("reads an args array with %s", (_, args) => {
    const { path, ctx } = codexHome("other");
    writeFileSync(path, `[mcp_servers.${SERVER_NAME}]\ncommand = '${OTHER_LAUNCHER.command}'\n${args}\nstartup_timeout_sec = 30\n`);
    expect(codex(ctx).registration).toBe("ours");
    expect(planSetup(ctx, { clients: ["codex"], skill: false, mcp: true })[0]!.upToDate).toBe(true);
  });

  it("still counts an entry that runs something else as the person's", () => {
    const { path, ctx } = codexHome("other");
    writeFileSync(path, `[mcp_servers.${SERVER_NAME}]\ncommand = 'my-server'\nargs = [\n  "--port",\n  "9",\n]\n`);
    expect(codex(ctx).registration).toBe("foreign");
  });

  it("reads command and args as a TOML parser does, for any strings in any layout", () => {
    // Characters that need care in TOML strings: quotes, backslashes, # and brackets, and non-ASCII.
    const str = fc.string({ unit: fc.constantFrom("a", "Z", "0", " ", "\\", '"', "'", "#", "[", "]", ",", "=", "é", "\u{1F600}", "\t") });
    const style = fc.constantFrom("basic", "literal");
    const render = (s: string, how: string): string => (how === "literal" && !s.includes("'") && !/[\t]/.test(s) ? `'${s}'` : JSON.stringify(s));
    fc.assert(
      fc.property(str, style, fc.array(fc.tuple(str, style), { maxLength: 4 }), fc.boolean(), fc.boolean(), fc.boolean(), (cmd, cmdStyle, args, wrapped, trailing, comments) => {
        const items = args.map(([s, how]) => render(s, how));
        const c = comments ? " # note" : "";
        const sep = wrapped ? `,${c}\n  ` : ", ";
        const body = items.length ? (wrapped ? `\n  ${items.join(sep)}${trailing ? "," : ""}${c}\n` : `${items.join(sep)}${trailing ? "," : ""}`) : "";
        const text = `[mcp_servers.${SERVER_NAME}]\ncommand = ${render(cmd, cmdStyle)}${c}\nargs = [${body}]${c}\n`;
        const expected = (parseToml(text) as { mcp_servers: Record<string, { command: string; args: string[] }> }).mcp_servers[SERVER_NAME]!;
        expect(parseTomlEntry(text)).toEqual({ command: expected.command, args: expected.args });
      }),
      { numRuns: 300 },
    );
  });
});
