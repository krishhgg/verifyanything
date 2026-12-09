import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { formatDoctor } from "../src/format.js";
import { clientStatus, resolveLauncher, SERVER_NAME, type NodeInstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Setup used to register process.execPath: an absolute path with the Node version in it, which goes
// away when a version manager or Homebrew upgrades Node. It now registers the stable path the
// installer keeps pointing at the current Node, when there is one.

afterAll(cleanupTemp);

function file(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

/** A shim: a script that runs a command, the way version managers install them. */
function script(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function link(path: string, target: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

const launch = (node: NodeInstall) => resolveLauncher("local", node).command;

describe.skipIf(process.platform === "win32")("the Node path setup registers", () => {
  it("is the link on PATH that runs this Node, for a tarball or Homebrew install", () => {
    const h = tempDir("va-node-");
    const exec = file(join(h, ".local", "lib", "nodejs", "node-v24.1.0-linux-x64", "bin", "node"));
    const bin = link(join(h, ".local", "bin", "node"), exec);
    // A different Node earlier on PATH is not this one.
    file(join(h, "other", "node"));
    expect(launch({ execPath: exec, home: h, platform: "linux", env: { PATH: [join(h, "other"), join(h, ".local", "bin")].join(":") } })).toBe(bin);

    const cellar = file(join(h, "homebrew", "Cellar", "node", "24.1.0", "bin", "node"));
    const brewBin = link(join(h, "homebrew", "bin", "node"), cellar);
    expect(launch({ execPath: cellar, home: h, platform: "darwin", env: { PATH: join(h, "homebrew", "bin") } })).toBe(brewBin);
  });

  it("is never a link in a repo: npx puts node_modules/.bin first on PATH, and the repo's own folders are its to change", () => {
    const h = tempDir("va-node-");
    const exec = file(join(h, ".nvm", "versions", "node", "v24.1.0", "bin", "node"));
    const repo = join(h, "code", "untrusted");
    mkdirSync(join(repo, ".git"), { recursive: true });
    // Each links to the Node running setup today; the repo can point it anywhere tomorrow.
    const planted = [join(repo, "node_modules", ".bin"), join(h, "code", "node_modules", ".bin"), join(repo, "tools")];
    for (const dir of planted) link(join(dir, "node"), exec);
    const node = (cwd: string): NodeInstall => ({ execPath: exec, home: h, platform: "linux", cwd, env: { PATH: [...planted, "/usr/bin"].join(":") } });
    expect(launch(node(repo))).toBe(exec);
    expect(launch(node(join(repo, "tools")))).toBe(exec);
  });

  it("is a link in the home folder when setup runs from the home folder, as the README says to", () => {
    const h = tempDir("va-node-");
    const exec = file(join(h, ".local", "lib", "nodejs", "node-v24.1.0-linux-x64", "bin", "node"));
    const bin = link(join(h, ".local", "bin", "node"), exec);
    expect(launch({ execPath: exec, home: h, platform: "linux", cwd: h, env: { PATH: join(h, ".local", "bin") } })).toBe(bin);
    // A home folder that is a git repo, for dotfiles, is still the person's.
    mkdirSync(join(h, ".git"));
    expect(launch({ execPath: exec, home: h, platform: "linux", cwd: h, env: { PATH: join(h, ".local", "bin") } })).toBe(bin);
  });

  it("is Homebrew's opt link when the brew bin folder is not on PATH", () => {
    const h = tempDir("va-node-");
    const cellar = file(join(h, "homebrew", "Cellar", "node@22", "22.9.0", "bin", "node"));
    const opt = link(join(h, "homebrew", "opt", "node@22"), join(h, "homebrew", "Cellar", "node@22", "22.9.0"));
    expect(launch({ execPath: cellar, home: h, platform: "darwin", env: { PATH: "/usr/bin" } })).toBe(join(opt, "bin", "node"));
  });

  it("is never a Volta, asdf, or mise shim, which picks its Node from the folder the agent opens", () => {
    const h = tempDir("va-node-");
    // Each shim runs this Node from the home folder, as setup tries it, and Node 18 in a repo that pins
    // it: Volta reads package.json "volta", asdf and mise read .tool-versions. Agents start the server
    // in the repo they have open, so the shim's answer in the home folder says nothing.
    const old = script(join(h, "node18"), "echo v18.20.4");
    const perFolder = (path: string): string =>
      script(path, `if [ -e package.json ] || [ -e .tool-versions ]; then exec "${old}" "$@"; fi\nexec "${process.execPath}" "$@"`);
    const cases: [string, string][] = [
      [join(h, ".volta", "tools", "image", "node", "24.1.0", "bin", "node"), join(h, ".volta", "bin", "node")],
      [join(h, ".asdf", "installs", "nodejs", "24.1.0", "bin", "node"), join(h, ".asdf", "shims", "node")],
      [join(h, ".local", "share", "mise", "installs", "node", "24.1.0", "bin", "node"), join(h, ".local", "share", "mise", "shims", "node")],
    ];
    for (const [exec, shim] of cases) {
      file(exec);
      perFolder(shim);
      expect(launch({ execPath: exec, home: h, platform: "linux", env: { PATH: "/usr/bin" } }), exec).toBe(exec);
    }
    // The folder variables do not change that.
    const volta = join(h, "tools", "volta");
    const exec = file(join(volta, "tools", "image", "node", "24.1.0", "bin", "node"));
    perFolder(join(volta, "bin", "node"));
    expect(launch({ execPath: exec, home: h, platform: "linux", env: { PATH: "", VOLTA_HOME: volta } })).toBe(exec);
  });

  it("is fnm's default alias, a link to one version folder that no repo can change", () => {
    const h = tempDir("va-node-");
    for (const fnm of [join(h, ".local", "share", "fnm"), join(h, "tools", "fnm")]) {
      const exec = file(join(fnm, "node-versions", "v24.1.0", "installation", "bin", "node"));
      link(join(fnm, "aliases", "default"), join(fnm, "node-versions", "v24.1.0", "installation"));
      expect(launch({ execPath: exec, home: h, platform: "linux", env: { PATH: "/usr/bin", FNM_DIR: join(h, "tools", "fnm") } })).toBe(join(fnm, "aliases", "default", "bin", "node"));
    }
  });

  it("keeps the versioned path when the stable one would not start this Node from an app's bare PATH", () => {
    const h = tempDir("va-node-");
    // asdf's generated shim runs `asdf exec`, and an app started from the desktop has no asdf on its PATH.
    const asdf = file(join(h, ".asdf", "installs", "nodejs", "24.1.0", "bin", "node"));
    script(join(h, ".asdf", "shims", "node"), 'exec asdf exec "node" "$@"');
    expect(launch({ execPath: asdf, home: h, platform: "linux", env: { PATH: "/usr/bin" } })).toBe(asdf);

    // fnm's default alias can name another version than the one running setup, here one too old to run the server.
    const fnm = join(h, ".local", "share", "fnm");
    const fnmExec = file(join(fnm, "node-versions", "v24.1.0", "installation", "bin", "node"));
    script(join(fnm, "node-versions", "v16.0.0", "installation", "bin", "node"), "echo v16.0.0");
    link(join(fnm, "aliases", "default"), join(fnm, "node-versions", "v16.0.0", "installation"));
    expect(launch({ execPath: fnmExec, home: h, platform: "linux", env: { PATH: "/usr/bin" } })).toBe(fnmExec);

    // A relative PATH entry names a different file from each folder an agent starts in.
    const tarball = file(join(h, "lib", "node-v24.1.0-linux-x64", "bin", "node"));
    link(join(h, "bin", "node"), tarball);
    expect(launch({ execPath: tarball, home: h, platform: "linux", env: { PATH: relative(process.cwd(), join(h, "bin")) } })).toBe(tarball);
  });

  it("stays the versioned path under nvm, which keeps no stable one, and a path with no version stays as it is", () => {
    const h = tempDir("va-node-");
    const nvm = file(join(h, ".nvm", "versions", "node", "v24.1.0", "bin", "node"));
    expect(launch({ execPath: nvm, home: h, platform: "linux", env: { PATH: join(h, ".nvm", "versions", "node", "v24.1.0", "bin") } })).toBe(nvm);
    const plain = file(join(h, "usr", "bin", "node"));
    expect(launch({ execPath: plain, home: h, platform: "linux", env: { PATH: "" } })).toBe(plain);
  });
});

function ctxWith(home: string, command: string, cli = join("/opt", "tools", "dist", "cli.js")): SetupContext {
  return { home, realHome: false, launcher: { kind: "local", command, args: [cli, "mcp"] } };
}

describe("after Node moves", () => {
  it("still knows its own entry when only the Node path changed", () => {
    const h = tempDir("va-node-");
    const cli = join("/opt", "tools", "dist", "cli.js");
    mkdirSync(join(h, ".cursor"));
    writeFileSync(join(h, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "/old/versions/node/v20.0.0/bin/node", args: [cli, "mcp"] } } }));
    expect(clientStatus(ctxWith(h, "/usr/local/bin/node", cli)).find((s) => s.id === "cursor")!.registration).toBe("ours");
  });

  it("doctor reports a registered command that no longer exists, and says to rerun setup", () => {
    const h = tempDir("va-node-");
    const cli = file(join(h, "pkg", "dist", "cli.js"));
    mkdirSync(join(h, ".cursor"));
    const gone = join(h, ".nvm", "versions", "node", "v20.0.0", "bin", "node");
    writeFileSync(join(h, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: gone, args: [cli, "mcp"] } } }));
    mkdirSync(join(h, ".codex"));
    // A global install that an nvm upgrade left behind with the old version.
    const goneScript = join(h, "lib", "node_modules", "verifyanything", "dist", "cli.js");
    writeFileSync(join(h, ".codex", "config.toml"), `[mcp_servers.${SERVER_NAME}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([goneScript, "mcp"])}\n`);

    const clients = clientStatus(ctxWith(h, process.execPath, cli));
    const cursor = clients.find((s) => s.id === "cursor")!;
    expect(cursor.registration).toBe("ours");
    expect(cursor.commandMissing).toBe(gone);
    expect(clients.find((s) => s.id === "codex")!.commandMissing).toBe(goneScript);
    expect(clients.find((s) => s.id === "claude-code")!.commandMissing).toBeUndefined();

    const text = formatDoctor({ probes: [], clients });
    expect(text).toContain(`Cursor       detected, registered, but ${gone} no longer exists`);
    expect(text).toContain("Run npx verifyanything@latest setup from your home folder to register a command that works.");
  });
});
