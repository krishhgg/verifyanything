import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { parse as parseToml } from "smol-toml";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME, type ClientId } from "../src/setup/clients.js";
import { cleanupTemp, OTHER_LAUNCHER, otherContext, tempDir } from "./helpers.js";

// `va doctor` tells people to rerun setup after a Node upgrade, and that run updates setup's entry to
// the new launcher. People add settings to that entry: env vars with a PATH or a token, a longer
// timeout. An update changes only the command and its arguments and keeps everything else.

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-update-");
  for (const d of [".cursor", ".codex"]) mkdirSync(join(h, d), { recursive: true });
  return h;
}

/** A context with this checkout's local launcher, or with a second one. */
const contextFor = (h: string, launcher: "local" | "other") => (launcher === "other" ? otherContext(h) : makeContext({ home: h, launcher }));
const OTHER_TEXT = [OTHER_LAUNCHER.command, ...OTHER_LAUNCHER.args].join(" ");

const run = (h: string, clients: ClientId[], launcher: "local" | "other") => {
  const ctx = contextFor(h, launcher);
  const plan = planSetup(ctx, { clients, skill: false, mcp: true });
  return { plan, results: applyActions(ctx, plan) };
};

function editJson(path: string, change: (entry: Record<string, unknown>) => void): void {
  const config = JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
  change(config.mcpServers[SERVER_NAME]!);
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
}

describe("updating setup's entry to a new launcher", () => {
  it.each([
    ["Cursor", "cursor", ".cursor/mcp.json"],
    ["Claude Code", "claude-code", ".claude.json"],
  ] as const)("keeps the env and other keys the person added to the %s entry", (_, client, rel) => {
    const h = home();
    const path = join(h, rel);
    expect(run(h, [client], "local").results.every((r) => r.ok)).toBe(true);
    editJson(path, (e) => {
      e.env = { PATH: "/opt/java/bin:/usr/bin:/bin", VA_TLA2TOOLS_JAR: "/opt/tla/tla2tools.jar" };
      e.timeout = 600000;
    });

    const { plan, results } = run(h, [client], "other");
    expect(plan[0]!.summary).toContain(OTHER_TEXT);
    expect(results.map((r) => r.ok)).toEqual([true]);
    const entry = (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers[SERVER_NAME]!;
    expect(entry).toMatchObject({
      command: OTHER_LAUNCHER.command,
      args: OTHER_LAUNCHER.args,
      env: { PATH: "/opt/java/bin:/usr/bin:/bin", VA_TLA2TOOLS_JAR: "/opt/tla/tla2tools.jar" },
      timeout: 600000,
    });
    // The plan says which of the person's settings the update keeps.
    expect(plan[0]!.keeps).toEqual(["env", "timeout"]);
  });

  it("keeps the keys, sub-tables, and comments the person added to the Codex table", () => {
    const h = home();
    const path = join(h, ".codex", "config.toml");
    expect(run(h, ["codex"], "local").results.every((r) => r.ok)).toBe(true);
    const tuned = readFileSync(path, "utf8")
      .replace("tool_timeout_sec = 1800", "tool_timeout_sec = 7200 # long TLC runs")
      .concat('enabled_tools = ["doctor", "survey"]\n\n[mcp_servers.verifyanything.env]\nVA_TLA2TOOLS_JAR = "/opt/tla/tla2tools.jar"\n\n[mcp_servers.other]\ncommand = "o"\n');
    writeFileSync(path, tuned);

    const { plan, results } = run(h, ["codex"], "other");
    expect(results.map((r) => r.ok)).toEqual([true]);
    const text = readFileSync(path, "utf8");
    // Only the command and args lines changed.
    expect(text).toBe(
      tuned
        .replace(/^command = .*$/m, `command = ${JSON.stringify(OTHER_LAUNCHER.command)}`)
        .replace(/^args = .*$/m, `args = ${JSON.stringify(OTHER_LAUNCHER.args)}`),
    );
    const server = (parseToml(text) as { mcp_servers: Record<string, Record<string, unknown>> }).mcp_servers[SERVER_NAME]!;
    expect(server).toMatchObject({ command: OTHER_LAUNCHER.command, tool_timeout_sec: 7200, enabled_tools: ["doctor", "survey"], env: { VA_TLA2TOOLS_JAR: "/opt/tla/tla2tools.jar" } });
    expect(plan[0]!.keeps).toEqual(["tool_timeout_sec", "enabled_tools", "env"]);
  });

  it("still knows the Codex table as setup's after an update that kept a comment after the args", () => {
    const h = home();
    const path = join(h, ".codex", "config.toml");
    // A global install's entry, which names the package in its command, with the person's comments.
    writeFileSync(path, `[mcp_servers.${SERVER_NAME}]\ncommand = "verifyanything"\nargs = ["mcp"] # note\n`);
    const { results } = run(h, ["codex"], "other");
    expect(results.map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
    expect(readFileSync(path, "utf8")).toContain(`args = ${JSON.stringify(OTHER_LAUNCHER.args)} # note`);
    // The next run finds it current, and uninstall still takes it out.
    const ctx = otherContext(h);
    expect(planSetup(ctx, { clients: ["codex"], skill: false, mcp: true })[0]!.upToDate).toBe(true);
    expect(applyActions(ctx, planUninstall(ctx, ["codex"])).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(path, "utf8")).not.toContain(SERVER_NAME);
  });

  it("says nothing about kept settings when the entry holds only what setup wrote", () => {
    const h = home();
    run(h, ["cursor", "codex", "claude-code"], "local");
    const { plan } = run(h, ["cursor", "codex", "claude-code"], "other");
    expect(plan.map((a) => a.keeps)).toEqual([undefined, undefined, undefined]);
  });

  it("still gives back the original file on uninstall, and takes the person's settings out with setup's entry", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    // The layout JSON.stringify writes, so the person's edit below changes nothing but setup's entry.
    const original = JSON.stringify({ mcpServers: { other: { command: "o" } } }, null, 2) + "\n";
    writeFileSync(path, original);
    run(h, ["cursor"], "local");
    editJson(path, (e) => {
      e.env = { TOKEN: "x" };
    });
    run(h, ["cursor"], "other");
    const ctx = otherContext(h);
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(`${path}.va.backup`)).toBe(false);
  });
});

const RUNS = Number(process.env.VA_PROPERTY_RUNS) || 100;
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

describe("updating setup's entry, on generated configs", () => {
  // Settings a person may add to setup's Codex table, with the key each sets.
  const tomlSettings: [string, string][] = [
    ["tool_timeout_sec", "tool_timeout_sec = 7200"],
    ["tool_timeout_sec", "tool_timeout_sec = 3600 # long TLC runs"],
    ["startup_timeout_sec", "startup_timeout_sec = 60"],
    ["enabled_tools", 'enabled_tools = ["doctor", "survey"]'],
    ["enabled_tools", 'enabled_tools = [\n  "doctor",\n  "survey",\n]'],
    ["cwd", 'cwd = "/home/me/work"'],
    ["env", 'env = { TOKEN = "t", PATH = "/opt/bin:/usr/bin" }'],
  ];
  const codexDoc = fc.record({
    launcher: fc.constantFrom<"local" | "other">("local", "other"),
    settings: fc.uniqueArray(fc.constantFrom(...tomlSettings), { selector: ([k]) => k, maxLength: 4 }),
    defaults: fc.boolean(),
    envTable: fc.boolean(),
    comment: fc.boolean(),
    after: fc.boolean(),
    crlf: fc.boolean(),
    finalNewline: fc.boolean(),
  });

  it("Codex: changes command and args, keeps every line the person added, and fills in only missing defaults", () => {
    fc.assert(
      fc.property(codexDoc, (d) => {
        // Envs and an env table cannot both be in one file.
        const settings = d.envTable ? d.settings.filter(([k]) => k !== "env") : d.settings;
        const h = home();
        const path = join(h, ".codex", "config.toml");
        const old = contextFor(h, d.launcher).launcher;
        const lines = ['model = "m"', "", `[mcp_servers.${SERVER_NAME}]`, `command = ${JSON.stringify(old.command)}`, `args = ${JSON.stringify(old.args)}`];
        if (d.defaults) lines.push(...["startup_timeout_sec = 30", "tool_timeout_sec = 1800"].filter((l) => !settings.some(([k]) => l.startsWith(k))));
        if (d.comment) lines.push("# my notes on this server");
        lines.push(...settings.map(([, l]) => l));
        if (d.envTable) lines.push("", `[mcp_servers.${SERVER_NAME}.env]`, 'VA_TLA2TOOLS_JAR = "/opt/tla/tla2tools.jar"');
        if (d.after) lines.push("", "[mcp_servers.other]", 'command = "o"');
        let text = lines.join("\n") + (d.finalNewline ? "\n" : "");
        if (d.crlf) text = text.replace(/\n/g, "\r\n");
        writeFileSync(path, text);
        const before = parseToml(text) as { mcp_servers: Record<string, Record<string, unknown>> };

        const next = d.launcher === "local" ? "other" : "local";
        const ctx = contextFor(h, next);
        const plan = planSetup(ctx, { clients: ["codex"], skill: false, mcp: true });
        expect(applyActions(ctx, plan).map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
        const written = readFileSync(path, "utf8");
        const after = parseToml(written) as { mcp_servers: Record<string, Record<string, unknown>> };

        const theirs = before.mcp_servers[SERVER_NAME]!;
        expect(plain(after.mcp_servers[SERVER_NAME])).toEqual(
          plain({ startup_timeout_sec: 30, tool_timeout_sec: 1800, ...theirs, command: ctx.launcher.command, args: ctx.launcher.args }),
        );
        expect(plain({ ...after, mcp_servers: { ...after.mcp_servers, [SERVER_NAME]: undefined } })).toEqual(plain({ ...before, mcp_servers: { ...before.mcp_servers, [SERVER_NAME]: undefined } }));
        for (const [, l] of settings) expect(written).toContain(d.crlf ? l.replace(/\n/g, "\r\n") : l);
        if (d.comment) expect(written).toContain("# my notes on this server");
        if (d.crlf) expect(written.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
        expect(written.endsWith("\n")).toBe(d.finalNewline);
        // The plan names the settings it keeps, and the next run finds nothing to change.
        const kept = [...new Set([...settings.map(([k]) => k), ...(d.envTable ? ["env"] : [])])];
        expect(new Set(plan[0]!.keeps ?? [])).toEqual(new Set(kept));
        expect(planSetup(ctx, { clients: ["codex"], skill: false, mcp: true })[0]!.upToDate).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  const jsonValue = fc.oneof(fc.string({ maxLength: 8 }), fc.integer(), fc.boolean(), fc.dictionary(fc.constantFrom("A", "B", "PATH"), fc.string({ maxLength: 8 }), { maxKeys: 2 }));
  it.each([["cursor", ".cursor/mcp.json"], ["claude-code", ".claude.json"]] as const)("%s: changes command and args and keeps every key the person added", (client, rel) => {
    fc.assert(
      fc.property(
        fc.record({
          launcher: fc.constantFrom<"local" | "other">("local", "other"),
          extra: fc.dictionary(fc.constantFrom("env", "timeout", "disabled", "autoApprove", "cwd"), jsonValue, { maxKeys: 3 }),
          indent: fc.constantFrom(2, 4, "\t"),
          others: fc.boolean(),
        }),
        (d) => {
          const h = home();
          const path = join(h, rel);
          const old = contextFor(h, d.launcher).launcher;
          const config = { theme: "dark", mcpServers: { ...(d.others ? { other: { command: "o", args: [] } } : {}), [SERVER_NAME]: { command: old.command, args: old.args, ...d.extra } } };
          const text = JSON.stringify(config, null, d.indent) + "\n";
          writeFileSync(path, text);
          const ctx = contextFor(h, d.launcher === "local" ? "other" : "local");
          expect(applyActions(ctx, planSetup(ctx, { clients: [client], skill: false, mcp: true })).map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
          const after = JSON.parse(readFileSync(path, "utf8")) as typeof config;
          const defaults = client === "claude-code" ? { type: "stdio", env: {} } : {};
          expect(after).toEqual({ ...config, mcpServers: { ...config.mcpServers, [SERVER_NAME]: { ...defaults, ...config.mcpServers[SERVER_NAME], command: ctx.launcher.command, args: ctx.launcher.args } } });
        },
      ),
      { numRuns: RUNS },
    );
  });
});
