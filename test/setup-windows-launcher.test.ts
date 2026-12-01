import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, clientStatus, planSetup, planUninstall, resolveLauncher, SERVER_NAME, type NodeInstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// On Windows, npx is npx.cmd, a script only cmd.exe runs. An MCP client starts its command as a
// program, so a bare "npx" fails there, and Claude Code's docs register stdio servers as `cmd /c npx`.
// These tests run anywhere: process.platform says win32, as in test/launch-windows.test.ts.

afterAll(cleanupTemp);

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => Object.defineProperty(process, "platform", { ...platform, value: "win32" }));
afterEach(() => Object.defineProperty(process, "platform", platform));

const win = (execPath: string): NodeInstall => ({ execPath, env: { PATH: "" }, home: "C:\\Users\\Ada", platform: "win32" });

describe("the launcher setup writes on Windows", () => {
  it("runs npx through cmd /c", () => {
    expect(resolveLauncher("npx", win("C:\\Program Files\\nodejs\\node.exe"))).toEqual({ kind: "npx", command: "cmd", args: ["/c", "npx", "-y", "verifyanything@latest", "mcp"] });
  });

  it("runs any other .cmd or .bat launcher through cmd /c, and an .exe directly", () => {
    const cmd = resolveLauncher("local", win("C:\\Users\\Ada\\scoop\\shims\\node.cmd"));
    expect(cmd.command).toBe("cmd");
    expect(cmd.args.slice(0, 2)).toEqual(["/c", "C:\\Users\\Ada\\scoop\\shims\\node.cmd"]);
    expect(cmd.args.at(-1)).toBe("mcp");
    expect(resolveLauncher("local", win("C:\\tools\\node.BAT")).args.slice(0, 2)).toEqual(["/c", "C:\\tools\\node.BAT"]);
    expect(resolveLauncher("local", win("C:\\Program Files\\nodejs\\node.exe")).command).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("stays plain npx elsewhere", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(resolveLauncher("npx", { execPath: "/usr/bin/node", env: {}, home: "/home/ada", platform: "linux" })).toEqual({ kind: "npx", command: "npx", args: ["-y", "verifyanything@latest", "mcp"] });
  });
});

describe("setup and uninstall with the cmd /c form on Windows", () => {
  const npx = (): SetupContext["launcher"] => resolveLauncher("npx", win("C:\\Program Files\\nodejs\\node.exe"));
  function home(entry?: unknown): { h: string; path: string; ctx: SetupContext } {
    const h = tempDir("va-win-launch-");
    mkdirSync(join(h, ".cursor"), { recursive: true });
    const path = join(h, ".cursor", "mcp.json");
    if (entry) writeFileSync(path, JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2));
    return { h, path, ctx: { home: h, realHome: false, launcher: npx() } };
  }
  const entryOf = (path: string): unknown => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers[SERVER_NAME];

  it("writes cmd /c npx, knows it as its own on the next run, and uninstall removes it", () => {
    const { path, ctx } = home();
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false })).map((r) => r.ok)).toEqual([true]);
    expect(entryOf(path)).toEqual({ command: "cmd", args: ["/c", "npx", "-y", "verifyanything@latest", "mcp"] });
    expect(planSetup(ctx, { clients: ["cursor"], skill: false })[0]!.upToDate).toBe(true);
    expect(clientStatus(ctx).find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandMissing: undefined });
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).map((r) => r.ok)).toEqual([true]);
  });

  it("updates a bare npx entry from an older setup to cmd /c npx, keeping the person's settings", () => {
    const { path, ctx } = home({ command: "npx", args: ["-y", "verifyanything@latest", "mcp"], env: { TOKEN: "t" } });
    const [plan] = planSetup(ctx, { clients: ["cursor"], skill: false });
    expect(plan!.blocked).toBeUndefined();
    expect(plan!.summary).toMatch(/^Update .*cmd \/c npx -y verifyanything@latest mcp/);
    applyActions(ctx, [plan!]);
    expect(entryOf(path)).toEqual({ command: "cmd", args: ["/c", "npx", "-y", "verifyanything@latest", "mcp"], env: { TOKEN: "t" } });
  });

  it("counts a cmd /c entry that starts this package through a .cmd Node as its own, and finds a missing one", () => {
    const script = join(tempDir("va-win-pkg-"), "dist", "cli.js");
    mkdirSync(join(script, ".."), { recursive: true });
    writeFileSync(script, "");
    const gone = "C:\\Users\\Ada\\old-node\\node.cmd";
    const { ctx } = home({ command: "cmd", args: ["/c", gone, script, "mcp"] });
    const local: SetupContext = { ...ctx, launcher: { kind: "local", command: "cmd", args: ["/c", "C:\\Users\\Ada\\scoop\\shims\\node.cmd", script, "mcp"] } };
    expect(clientStatus(local).find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandMissing: gone });
  });

  it("leaves a cmd /c entry the person wrote for another server alone", () => {
    const { ctx } = home({ command: "cmd", args: ["/c", "my-server.cmd", "--stdio"] });
    expect(planSetup(ctx, { clients: ["cursor"], skill: false })[0]!.blocked).toMatch(/did not create/);
    expect(planUninstall(ctx, ["cursor"])).toEqual([]);
  });
});
