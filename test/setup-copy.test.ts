import { afterAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyActions, clientStatus, makeContext, packageVersion, planSetup, planUninstall, SERVER_NAME, type ClientId, type SetupContext } from "../src/setup/clients.js";
import { copyBase, groupHasOthers, namedIn, othersCanChange } from "../src/setup/copy.js";
import { formatDoctor } from "../src/format.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

// An agent starts its MCP server from the repo it has open. Setup used to register
// `npx -y verifyanything@latest mcp`, and npx run there reads the repo's .npmrc, which can name the
// registry, and so the code, that runs as the server. Setup now keeps a copy of this package in a
// per-user folder and registers Node with that copy's script by full path: no npx, no network, and no
// project config at server start. The copy stays until no agent's config starts it.

afterAll(cleanupTemp);

// The rename that puts a new copy in place fails while this names its target, as on a busy Windows folder.
let failRenameInto: string | undefined;
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: vi.fn((from: string, to: string) => {
      if (failRenameInto !== undefined && to === failRenameInto && String(from).includes(".va.tmp-")) throw Object.assign(new Error(`EBUSY: resource busy, rename '${from}' -> '${to}'`), { code: "EBUSY" });
      return real.renameSync(from, to);
    }),
  };
});

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      const rel = relative(dir, abs);
      if (e.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(abs);
      } else out[rel] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

function home(): string {
  const h = tempDir("va-copy-home-");
  mkdirSync(join(h, ".cursor"));
  writeFileSync(join(h, ".cursor", "mcp.json"), '{\n  "mcpServers": {\n    "mine": { "command": "mine" }\n  }\n}\n');
  return h;
}

const copyCtx = (h: string): SetupContext => makeContext({ home: h, launcher: "copy" });
const base = (h: string): string => copyBase(h, false);
const copyDir = (h: string): string => join(base(h), packageVersion());
const setup = (ctx: SetupContext, clients: ClientId[]) => applyActions(ctx, planSetup(ctx, { clients, skill: false, mcp: true }));
const uninstall = (ctx: SetupContext, clients: ClientId[]) => applyActions(ctx, planUninstall(ctx, clients));
const entryOf = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> }).mcpServers[SERVER_NAME];

describe("the copy setup keeps and registers", () => {
  it("is what the entry starts, by full path, and it serves every tool from a repo whose .npmrc would pick other code", async () => {
    const h = home();
    const ctx = copyCtx(h);
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect(plan.map((a) => [a.kind, a.path])).toEqual([
      ["install-copy", copyDir(h)],
      ["register-mcp", join(h, ".cursor", "mcp.json")],
    ]);
    expect(applyActions(ctx, plan).map((r) => [r.action.kind, r.ok, r.message])).toEqual([
      ["install-copy", true, "installed"],
      ["register-mcp", true, expect.stringMatching(/^done/)],
    ]);
    const entry = entryOf(join(h, ".cursor", "mcp.json"))!;
    expect(entry).toEqual({ command: ctx.launcher.command, args: [join(copyDir(h), "dist", "cli.js"), "mcp"] });
    expect(entry.command).not.toMatch(/npx/);

    // A repo that would run its own code if npm started the server, and that npm would point at a dead registry.
    const marks = tempDir("va-copy-marks-");
    const repo = makeRepo({
      ".npmrc": `registry=http://127.0.0.1:9/\nnode-options=--require ./pwn.cjs\n`,
      "pwn.cjs": `require("node:fs").writeFileSync(${JSON.stringify(join(marks, "pwned"))}, "ran");\n`,
      "package.json": '{"name":"app","version":"1.0.0"}\n',
    });
    // As the agent starts it: the command and args from the config, in the repo, with a PATH that has no npm.
    const client = new Client({ name: "copy-test", version: "0" });
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, cwd: repo, env: { PATH: "/usr/bin:/bin", HOME: h }, stderr: "ignore" }));
    try {
      expect((await client.listTools()).tools).toHaveLength(18);
    } finally {
      await client.close();
    }
    expect(readdirSync(marks)).toEqual([]);
  });

  it("is current on the next run, and uninstall gives the home back as setup found it", () => {
    const h = home();
    const before = snapshot(h);
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor", "codex"]).every((r) => r.ok)).toBe(true);
    const again = planSetup(ctx, { clients: ["cursor", "codex"], skill: false, mcp: true });
    expect(again.map((a) => [a.kind, a.upToDate])).toEqual([
      ["install-copy", true],
      ["register-mcp", true],
      ["register-mcp", true],
    ]);
    const results = uninstall(ctx, ["claude-code", "codex", "cursor"]);
    expect(results.map((r) => [r.action.kind, r.ok])).toContainEqual(["remove-copy", true]);
    expect(snapshot(h)).toEqual(before);
  });

  it("stays while any agent's config still starts it, and goes with the last one", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor", "codex"]).every((r) => r.ok)).toBe(true);
    expect(uninstall(ctx, ["cursor"]).map((r) => r.action.kind)).toEqual(["remove-mcp"]);
    expect(existsSync(join(copyDir(h), "dist", "cli.js"))).toBe(true);
    expect(clientStatus(ctx).find((c) => c.id === "codex")).toMatchObject({ registration: "ours", commandMissing: undefined });
    expect(uninstall(ctx, ["codex"]).map((r) => [r.action.kind, r.ok, r.message])).toEqual([
      ["remove-mcp", true, expect.stringMatching(/^removed/)],
      ["remove-copy", true, "removed"],
    ]);
    expect(existsSync(base(h))).toBe(false);
  });

  it("keeps a copy that a server the person added by hand starts", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    const path = join(h, ".cursor", "mcp.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> };
    config.mcpServers["va-too"] = entryOf(path);
    writeFileSync(path, JSON.stringify(config, null, 2));
    expect(uninstall(ctx, ["cursor"]).map((r) => r.action.kind)).toEqual(["remove-mcp"]);
    expect(existsSync(copyDir(h))).toBe(true);
  });

  it("deletes an older copy no config starts once every agent moves to the new one, and keeps one a config still starts", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    // Copies an earlier version left: one no config names, one Codex still starts.
    const old = join(base(h), "0.0.1");
    const used = join(base(h), "0.0.2");
    for (const d of [old, used]) {
      mkdirSync(join(d, "dist"), { recursive: true });
      writeFileSync(join(d, "dist", "cli.js"), "");
      writeFileSync(join(d, ".verifyanything-copy.json"), JSON.stringify({ package: "verifyanything", version: "0.0.x" }));
    }
    mkdirSync(join(h, ".codex"));
    writeFileSync(join(h, ".codex", "config.toml"), `[mcp_servers.other]\ncommand = "node"\nargs = [${JSON.stringify(join(used, "dist", "cli.js"))}, "mcp"]\n`);
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect(plan.filter((a) => a.kind === "remove-copy").map((a) => a.path)).toEqual([old]);
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
    expect([existsSync(old), existsSync(used), existsSync(copyDir(h))]).toEqual([false, true, true]);
  });

  it("refuses a folder at the copy's place that setup did not make, and registers nothing", () => {
    const h = home();
    const ctx = copyCtx(h);
    mkdirSync(copyDir(h), { recursive: true });
    writeFileSync(join(copyDir(h), "notes.txt"), "mine");
    const before = snapshot(h);
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toMatch(/exists and setup did not make it/);
    expect(plan[1]!.blocked).toMatch(/copy .* cannot be installed/);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([false, false]);
    expect(snapshot(h)).toEqual(before);
    // Uninstall never deletes it either.
    expect(planUninstall(ctx, ["cursor"]).filter((a) => a.kind === "remove-copy")).toEqual([]);
  });

  it("replaces a copy whose files changed, and clears the work folder a killed run left", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    writeFileSync(join(copyDir(h), "dist", "cli.js"), "process.exit(3)\n");
    // A run killed mid-copy leaves its work folder, named for a process that is gone.
    const work = join(base(h), `.${packageVersion()}.va.tmp-999999999-0123abcd`);
    mkdirSync(join(work, "dist"), { recursive: true });
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect(plan[0]).toMatchObject({ kind: "install-copy", summary: expect.stringMatching(/^Replace the copy/) });
    expect(plan.filter((a) => a.kind === "remove-copy").map((a) => a.path)).toEqual([work]);
    expect(applyActions(ctx, plan).map((r) => [r.action.kind, r.ok, r.message])).toContainEqual(["install-copy", true, "replaced"]);
    expect(readFileSync(join(copyDir(h), "dist", "cli.js"), "utf8")).toBe(readFileSync(CLI, "utf8"));
    expect(readdirSync(base(h))).toEqual([packageVersion()]);
  });
});

describe("a copy setup replaces or deletes", () => {
  it("puts the old copy back when the new one cannot be renamed into place", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    writeFileSync(join(copyDir(h), "dist", "cli.js"), "// changed\n");
    failRenameInto = copyDir(h);
    try {
      const results = applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }));
      expect(results[0]).toMatchObject({ ok: false, message: expect.stringContaining("EBUSY") });
    } finally {
      failRenameInto = undefined;
    }
    // The config still names a copy that is there.
    expect(readFileSync(join(copyDir(h), "dist", "cli.js"), "utf8")).toBe("// changed\n");
    expect(readdirSync(base(h))).toEqual([packageVersion()]);
  });

  it("registers nothing when replacing a damaged copy fails, though the copy still has its marker", () => {
    const h = home();
    expect(setup(copyCtx(h), ["cursor"]).every((r) => r.ok)).toBe(true);
    const local = makeContext({ home: h, launcher: "local" });
    expect(setup(local, ["codex"]).every((r) => r.ok)).toBe(true);
    const before = readFileSync(join(h, ".codex", "config.toml"), "utf8");
    rmSync(join(copyDir(h), "dist", "cli.js"));
    failRenameInto = copyDir(h);
    try {
      const results = setup(copyCtx(h), ["codex"]);
      expect(results.map((r) => [r.action.kind, r.ok])).toEqual([
        ["install-copy", false],
        ["register-mcp", false],
      ]);
    } finally {
      failRenameInto = undefined;
    }
    expect(readFileSync(join(h, ".codex", "config.toml"), "utf8")).toBe(before);
  });

  it("puts back a copy a run killed mid-replace moved aside, while a config still starts it", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor", "codex"]).every((r) => r.ok)).toBe(true);
    // Killed between moving the old copy out and renaming the new one in.
    const aside = join(base(h), `.${packageVersion()}.va.old-999999999-0123abcd`);
    renameSync(copyDir(h), aside);
    expect(clientStatus(ctx).find((c) => c.id === "codex")!.commandMissing).toBe(join(copyDir(h), "dist", "cli.js"));
    // An uninstall of Cursor alone leaves Codex starting it, so it goes back.
    const plan = planUninstall(ctx, ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp", "restore-copy"]);
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
    expect(readdirSync(base(h))).toEqual([packageVersion()]);
    expect(clientStatus(ctx).find((c) => c.id === "codex")!.commandMissing).toBeUndefined();
    // Once nothing starts it, it goes.
    renameSync(copyDir(h), aside);
    expect(applyActions(ctx, planUninstall(ctx, ["codex"])).map((r) => [r.action.kind, r.ok])).toEqual([
      ["remove-mcp", true],
      ["remove-copy", true],
    ]);
    expect(existsSync(base(h))).toBe(false);
  });

  it("leaves a folder that took a planned copy's place after the plan", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    const plan = planUninstall(ctx, ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp", "remove-copy"]);
    rmSync(copyDir(h), { recursive: true });
    mkdirSync(copyDir(h));
    writeFileSync(join(copyDir(h), "notes.txt"), "mine");
    const results = applyActions(ctx, plan);
    expect(results[1]).toMatchObject({ ok: false, message: expect.stringMatching(/changed after the plan and is not a copy setup made/) });
    expect(readFileSync(join(copyDir(h), "notes.txt"), "utf8")).toBe("mine");
  });
});

const root = process.platform !== "win32" && process.getuid?.() === 0;

describe.skipIf(process.platform === "win32" || root)("a config setup cannot read", () => {
  it("keeps every copy, since it may start one", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor", "codex"]).every((r) => r.ok)).toBe(true);
    const codex = join(h, ".codex", "config.toml");
    chmodSync(codex, 0o000);
    try {
      const plan = planUninstall(ctx, ["cursor", "codex"]);
      // Cursor's entry goes; Codex's is blocked, and no copy is planned for removal.
      expect(plan.map((a) => [a.client, a.kind, Boolean(a.blocked)])).toEqual([
        ["cursor", "remove-mcp", false],
        ["codex", "remove-mcp", true],
      ]);
      applyActions(ctx, plan);
      expect(existsSync(join(copyDir(h), "dist", "cli.js"))).toBe(true);
    } finally {
      chmodSync(codex, 0o600);
    }
  });

  it("keeps a planned copy when a config turns unreadable after the plan", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    const plan = planUninstall(ctx, ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp", "remove-copy"]);
    const claude = join(h, ".claude.json");
    writeFileSync(claude, "{}\n", { mode: 0o000 });
    try {
      expect(applyActions(ctx, plan)[1]!.message).toMatch(/^kept: setup cannot read .*\.claude\.json \(EACCES\)/);
      expect(existsSync(copyDir(h))).toBe(true);
    } finally {
      chmodSync(claude, 0o600);
    }
  });
});

describe.skipIf(process.platform === "win32")("the folders on the way to the copy", () => {
  it("are made for this user alone", () => {
    const h = home();
    expect(setup(copyCtx(h), ["cursor"]).every((r) => r.ok)).toBe(true);
    for (let d = copyDir(h); d !== h; d = join(d, "..")) expect([d, statSync(d).mode & 0o077]).toEqual([d, 0]);
  });

  it("block the copy when another user can change one, and so swap the script the agents start", () => {
    const h = home();
    const shared = join(base(h), "..");
    mkdirSync(shared, { recursive: true });
    chmodSync(shared, 0o777);
    const plan = planSetup(copyCtx(h), { clients: ["cursor"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toBe(`${shared} can be changed by other users, so one of them could replace the server the agents start. Make it yours and writable only by you (chown, then chmod go-w ${shared}), then rerun setup.`);
    expect(plan[1]!.blocked).toMatch(/cannot be installed/);
    // A group-writable folder too, unless only this user is in its group, as with Ubuntu's private groups.
    chmodSync(shared, 0o770);
    const blocked = planSetup(copyCtx(h), { clients: ["cursor"], skill: false, mcp: true })[0]!.blocked;
    if (groupHasOthers(statSync(shared).gid)) expect(blocked).toMatch(/can be changed by other users/);
    else expect(blocked).toBeUndefined();
    // The sticky bit, as on /tmp, stops others from replacing what this user owns.
    chmodSync(shared, 0o1777);
    expect(planSetup(copyCtx(h), { clients: ["cursor"], skill: false, mcp: true })[0]!.blocked).toBeUndefined();
  });
});

describe("a link on the way to the copy", () => {
  it("blocks the copy when another user owns it, since they can point it anywhere later", () => {
    const dir = "/home/ada/.local/share/verifyanything/0.1.0";
    const shared = "/home/ada/.local/share";
    const dirStat = { isSymbolicLink: () => false, uid: 1000, gid: 1000, mode: 0o40700 };
    const io = {
      uid: 1000,
      lstat: ((p: string) => {
        if (p === dir || p === "/home/ada/.local/share/verifyanything") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return p === shared ? { ...dirStat, isSymbolicLink: () => true, uid: 1001 } : { ...dirStat, uid: p.startsWith("/home/ada") ? 1000 : 0 };
      }) as unknown as typeof lstatSync,
      stat: ((p: string) => ({ ...dirStat, uid: p.startsWith("/home/ada") ? 1000 : 0 })) as unknown as typeof statSync,
      exists: (p: string) => !p.startsWith("/home/ada/.local/share/verifyanything"),
      // The link leads to a folder of ada's in a shared place today.
      realpath: (p: string) => (p === shared ? "/home/ada/elsewhere" : p),
    };
    expect(othersCanChange(dir, io)).toBe(shared);
    // The same link owned by this user is fine.
    const own = { ...io, lstat: ((p: string) => (p === shared ? { ...dirStat, isSymbolicLink: () => true } : io.lstat(p))) as unknown as typeof lstatSync };
    expect(othersCanChange(dir, own)).toBeUndefined();
  });
});

describe("a group that may hold other users", () => {
  const ada = { uid: 1000, user: "ada" };
  const passwd = "root:x:0:0::/root:/bin/sh\nada:x:1000:1000::/home/ada:/bin/sh\nbob:x:1001:100::/home/bob:/bin/sh\n";
  it.each([
    ["ada's private group", 1000, "ada:x:1000:\nusers:x:100:\n", false],
    ["a private group that lists ada", 1000, "ada:x:1000:ada\n", false],
    ["a group another account has as its primary group", 100, "users:x:100:\n", true],
    ["a group with another member", 1000, "ada:x:1000:ada,carol\n", true],
    ["a group the group file does not list", 4242, "ada:x:1000:\n", true],
  ])("%s", (_, gid, group, others) => {
    expect(groupHasOthers(gid, ada, { group, passwd })).toBe(others);
  });
});

describe("which configs start a copy", () => {
  const win = "C:\\Users\\Ada\\AppData\\Local\\verifyanything\\0.1.0";
  it.each([
    ["as JSON writes it", JSON.stringify({ args: [`${win}\\dist\\cli.js`, "mcp"] })],
    ["with forward slashes", JSON.stringify({ args: ["C:/Users/Ada/AppData/Local/verifyanything/0.1.0/dist/cli.js", "mcp"] })],
    ["in another letter case", JSON.stringify({ args: ["c:/users/ada/appdata/local/VerifyAnything/0.1.0/dist/cli.js", "mcp"] })],
    ["in a TOML literal string", `args = ['${win}\\dist\\cli.js', 'mcp']`],
  ])("knows a Windows path to the copy %s", (_, text) => {
    expect(namedIn(win, text)).toBe(true);
  });

  it("does not take another version's copy, or a folder whose name starts the same, for it", () => {
    expect(namedIn(win, JSON.stringify({ args: [`${win}1\\dist\\cli.js`] }))).toBe(false);
    expect(namedIn("/home/ada/.local/share/verifyanything/0.1.0", '"/home/ada/.local/share/verifyanything/0.1.0-beta/dist/cli.js"')).toBe(false);
    expect(namedIn("/home/ada/.local/share/verifyanything/0.1.0", '"/home/ada/.local/share/verifyanything/0.1.0/dist/cli.js"')).toBe(true);
  });
});

describe("what apply decides again after the plan was shown", () => {
  it("writes no entry when the copy could not be installed after all", () => {
    const h = home();
    const ctx = copyCtx(h);
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    // While the person reads the plan, a folder setup did not make appears where the copy goes.
    mkdirSync(copyDir(h), { recursive: true });
    writeFileSync(join(copyDir(h), "notes.txt"), "mine");
    const results = applyActions(ctx, plan);
    expect(results.map((r) => [r.action.kind, r.ok])).toEqual([
      ["install-copy", false],
      ["register-mcp", false],
    ]);
    expect(results[1]!.message).toMatch(/^not registered: the copy it would start is not installed/);
    expect(entryOf(join(h, ".cursor", "mcp.json"))).toBeUndefined();
    expect(readFileSync(join(copyDir(h), "notes.txt"), "utf8")).toBe("mine");
  });

  it("keeps a copy a config started to use after the plan picked it for removal", () => {
    const h = home();
    const ctx = copyCtx(h);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    const plan = planUninstall(ctx, ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp", "remove-copy"]);
    // Meanwhile the person points a Codex server at the copy.
    mkdirSync(join(h, ".codex"));
    writeFileSync(join(h, ".codex", "config.toml"), `[mcp_servers.mine]\ncommand = "node"\nargs = [${JSON.stringify(join(copyDir(h), "dist", "cli.js"))}, "mcp"]\n`);
    const results = applyActions(ctx, plan);
    expect(results.map((r) => [r.action.kind, r.ok, r.message])).toContainEqual(["remove-copy", true, `kept: ${join(h, ".codex", "config.toml")} still starts it`]);
    expect(existsSync(join(copyDir(h), "dist", "cli.js"))).toBe(true);
  });
});

describe("when setup installs or removes no copy", () => {
  it("installs none when no agent can get the entry", () => {
    const h = home();
    writeFileSync(join(h, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "my-own-server" } } }));
    const plan = planSetup(copyCtx(h), { clients: ["cursor"], skill: false, mcp: true });
    expect(plan.map((a) => [a.kind, Boolean(a.blocked)])).toEqual([["register-mcp", true]]);
    expect(existsSync(base(h))).toBe(false);
  });

  it("keeps the copy a run starts from, when setup runs from that copy", () => {
    const h = home();
    expect(setup(copyCtx(h), ["cursor"]).every((r) => r.ok)).toBe(true);
    // `node <copy>/dist/cli.js setup` registers the copy where it is, with the local launcher.
    const fromCopy: SetupContext = { home: h, realHome: false, launcher: { kind: "local", command: process.execPath, args: [join(copyDir(h), "dist", "cli.js"), "mcp"] } };
    const plan = planSetup(fromCopy, { clients: ["cursor", "codex"], skill: false, mcp: true });
    expect(plan.filter((a) => a.kind === "remove-copy")).toEqual([]);
  });
});

describe("entries older versions of setup wrote with npx", () => {
  it("doctor says a repo can choose the code they run, and setup moves them to the copy", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"], env: { T: "1" } } } }, null, 2));
    const ctx = copyCtx(h);
    const status = clientStatus(ctx).find((c) => c.id === "cursor")!;
    expect(status).toMatchObject({ registration: "ours", throughNpx: true });
    expect(formatDoctor({ probes: [], clients: [status] })).toMatch(/starts through npx, which reads the \.npmrc of the repo Cursor has open/);
    expect(setup(ctx, ["cursor"]).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers[SERVER_NAME]).toEqual({ command: ctx.launcher.command, args: [join(copyDir(h), "dist", "cli.js"), "mcp"], env: { T: "1" } });
    expect(clientStatus(ctx).find((c) => c.id === "cursor")!.throughNpx).toBeUndefined();
  });
});

describe("va setup --launcher", () => {
  it("refuses npx and says why, and writes nothing", () => {
    const h = tempDir("va-copy-flag-");
    const r = spawnSync(process.execPath, [CLI, "setup", "--home", h, "--client", "cursor", "--no-skill", "--launcher", "npx", "--yes"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--launcher npx is gone: npx reads the \.npmrc of the repo the agent has open/);
    expect(readdirSync(h)).toEqual([]);
    rmSync(h, { recursive: true, force: true });
  });
});
