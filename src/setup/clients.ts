import { type Stats, chmodSync, closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { execProgram, findWindowsProgram, fullWindowsPath, repoFolder, which, windowsShell } from "../core/exec.js";
import { findServer, hasServers, nodeValue, readJsonConfig, removeServer, setServer, updateServer, type JsonEditOptions } from "./jsonEdit.js";
import type { Node } from "jsonc-parser";
import {
  clearStaleLockFile,
  copiesIn,
  copyBase,
  copyChanged,
  copyConfigs,
  copyFolders,
  copyHasValidHash,
  copyState,
  inspectLauncherLock,
  inspectLauncherMeta,
  inspectManagedCopy,
  inspectManagedLauncher,
  installCopy,
  installManagedLauncher,
  isCopy,
  isExecutableFile,
  isLauncherLockName,
  isLauncherWorkName,
  isManagedCopyDir,
  isReadableFile,
  isStaleLauncherWork,
  isStaleWork,
  LAUNCHER_META,
  launcherDir,
  launcherMetaFolders,
  launcherMetaSkills,
  managedLauncherPath,
  type ManagedCopyProblem,
  movedAside,
  namedIn,
  othersCanChange,
  othersMessage,
  parseManagedLauncher,
  planCopy,
  recordConfig,
  recordLauncherSkill,
  removeCopy,
  removeManagedLauncher,
  renderManagedLauncher,
  restoreMovedAside,
  staleCopyWork,
  staleLauncherLocks,
  staleLauncherWork,
  withLauncherLock,
  withSetupLock,
  type CopyPlan,
} from "./copy.js";

export type ClientId = "claude-code" | "codex" | "cursor" | "gemini-cli";
export const CLIENT_IDS: ClientId[] = ["claude-code", "codex", "cursor", "gemini-cli"];
export const SERVER_NAME = "verifyanything";
export const SKILL_NAME = "verify-anything";
const MARKER = ".verifyanything.json";

export function packageRoot(): string {
  // dist/setup/clients.js and src/setup/clients.ts both sit two levels below the package root.
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

export interface Launcher {
  /** copy: a copy of this package setup keeps in a per-user folder. local: this package where it is. */
  kind: "copy" | "local";
  command: string;
  args: string[];
  /** Why setup cannot register this launcher, such as a Node path cmd.exe cannot start on Windows. */
  problem?: string;
  /** For the copy launcher: the package to copy and where the copy goes. */
  copy?: { root: string; base: string; dir: string };
}

export type LauncherMode = "auto" | "copy" | "local";

/** The Node running setup, and where to look for a path to it that survives an upgrade. */
export interface NodeInstall {
  execPath: string;
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  /** The version execPath runs, such as v24.1.0. Defaults to this process's. */
  version?: string;
  /** The folder setup runs in, which a program lookup on Windows skips. Defaults to this process's. */
  cwd?: string;
}

function thisNode(): NodeInstall {
  return { execPath: process.execPath, env: process.env, home: homedir(), platform: process.platform, cwd: process.cwd() };
}

/** A path with a Node version in it, such as .../node/24.1.0/bin/node, which an upgrade deletes. */
function versioned(path: string): boolean {
  return path.split(/[\\/]/).some((part) => /^v?\d+\.\d+/.test(part) || /^node-v\d/.test(part) || part === "Cellar" || part === "fnm_multishells" || part === "_npx");
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function under(path: string, dir: string): boolean {
  return realpathOr(path).startsWith(realpathOr(dir) + sep);
}

/**
 * fnm's default alias: a link to one version folder, which `fnm default` repoints after an upgrade. Volta,
 * asdf, and mise also keep one shim in front of every version, but theirs picks the version from the
 * folder it starts in: Volta reads the nearest package.json "volta" pin, asdf and mise read
 * .tool-versions, and Volta and mise download a pinned version they do not have. Agents start the server
 * in the repo they have open, so that repo would choose, and could download, the Node that runs it.
 * Under those managers setup writes the path of the Node it runs with, as under nvm.
 */
function managerLinks(n: NodeInstall): { versions: string; link: string }[] {
  const data = n.env.XDG_DATA_HOME ?? join(n.home, ".local", "share");
  const fnm = [n.env.FNM_DIR, join(data, "fnm"), join(n.home, "Library", "Application Support", "fnm"), join(n.home, ".fnm")].filter((d): d is string => Boolean(d));
  return fnm.map((d) => ({ versions: join(d, "node-versions"), link: join(d, "aliases", "default", "bin", "node") }));
}

/**
 * An absolute path to Node that survives an upgrade. process.execPath has the version in it when a
 * version manager or Homebrew installed Node, and the upgrade deletes that folder. Most installers
 * keep a stable path that points at the current Node: Homebrew's bin and opt links, a tarball's link
 * in ~/.local/bin, and fnm's default alias. An absolute path still starts from an app whose PATH has no
 * node on it. nvm keeps no such path, and the shims of Volta, asdf, and mise let the repo an agent has
 * open choose the Node. Under those this is the versioned path, and `va doctor` reports it once that
 * version is gone.
 */
export function stableNodePath(n: NodeInstall = thisNode()): string {
  const exec = n.execPath;
  if (!versioned(exec)) return exec;
  const real = realpathOr(exec);
  // The repo setup runs in, if any: a link there runs this Node today and whatever the repo wants later.
  // A home folder that is a git repo, for dotfiles, is still the person's.
  const cwd = resolve(n.cwd ?? process.cwd());
  const top = repoFolder(cwd);
  const repo = existsSync(join(top, ".git")) && !(resolve(n.home) === top || resolve(n.home).startsWith(top + sep)) ? top : undefined;
  for (const dir of (n.env.PATH ?? "").split(delimiter)) {
    // A relative entry names a different file from each folder an agent starts in. A node_modules
    // folder is a project's, which npx puts first on PATH for the folder it runs in and each above it.
    if (!dir || !isAbsolute(dir) || dir.split(/[\\/]/).includes("node_modules") || resolve(dir) === cwd) continue;
    if (repo && (resolve(dir) === repo || resolve(dir).startsWith(repo + sep) || under(dir, repo))) continue;
    const candidate = join(dir, n.platform === "win32" ? "node.exe" : "node");
    if (!versioned(candidate) && existsSync(candidate) && realpathOr(candidate) === real) return candidate;
  }
  const brew = /^(.*)[\\/]Cellar[\\/]([^\\/]+)[\\/]/.exec(exec);
  if (brew) {
    const opt = join(brew[1]!, "opt", brew[2]!, "bin", "node");
    if (existsSync(opt) && startsThisNode(opt, n)) return opt;
  }
  for (const m of managerLinks(n)) if (under(exec, m.versions) && existsSync(m.link) && startsThisNode(m.link, n)) return m.link;
  return exec;
}

/**
 * Whether `candidate` runs this same Node when an agent starts it from the desktop, where PATH holds
 * only the system folders. A link to this binary does. Homebrew's opt link and fnm's default alias must
 * be tried: either may name another Node than the one running setup. On Windows they are taken as
 * they are.
 */
function startsThisNode(candidate: string, n: NodeInstall): boolean {
  if (realpathOr(candidate) === realpathOr(n.execPath)) return true;
  if (n.platform === "win32") return true;
  try {
    const out = execFileSync(candidate, ["-p", "process.version"], {
      cwd: n.home,
      env: { PATH: "/usr/bin:/bin", HOME: n.home },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
    return out.trim() === (n.version ?? process.version);
  } catch {
    return false;
  }
}

/** The command a person typed to run this CLI: `npx verifyanything` when npx started it, `va` otherwise. */
export function cliName(): string {
  return /[\\/]_npx[\\/]/.test(packageRoot()) ? "npx verifyanything" : "va";
}

/**
 * Whether `cmd.exe /c` reads these arguments back as they are, once the agent quotes each one that has
 * a space. cmd.exe keeps the quotes only around the first one, and only when they hold none of & < > ( )
 * @ ^ |, such as the parentheses in C:\\Program Files (x86). The others must have no space and nothing
 * cmd.exe acts on.
 */
function cmdReads([program, ...rest]: string[]): boolean {
  return !/[&<>()@^|%!"]/.test(program!) && rest.every((a) => !/[\s&<>()^|%!"]/.test(a));
}

/**
 * On Windows, setup writes full paths. An agent starts its command from the folder it has open, and
 * Windows looks a bare name up in that folder before PATH, so a repo could ship its own cmd.exe or
 * node.cmd. A Node that is a .cmd or .bat file, such as a scoop shim, runs through `cmd.exe /c`, the form
 * Claude Code's docs give. A PATH folder with a Node version in it, such as the one fnm adds for each
 * shell, is a link that may go away, so setup writes the folder it links to.
 */
function forPlatform(entry: { command: string; args: string[] }, node: NodeInstall): { command: string; args: string[]; problem?: string } {
  if (node.platform !== "win32") return entry;
  let command = entry.command;
  if (!fullWindowsPath(command)) {
    const found = findWindowsProgram(command, node.env, node.cwd ?? process.cwd());
    if (!found) {
      return {
        ...entry,
        problem: `Setup could not find ${command} in a folder on your PATH. On Windows, setup writes the full path to ${command}, so an agent never runs a ${command} from the repo it has open. Install Node.js from nodejs.org, open a new terminal, and rerun setup.`,
      };
    }
    command = versioned(found) ? realpathOr(found) : found;
  }
  if (!/\.(cmd|bat)$/i.test(command)) return { command, args: entry.args };
  const args = [command, ...entry.args];
  if (!cmdReads(args)) {
    return {
      ...entry,
      problem: `Setup cannot start ${command} on Windows: it runs only through cmd.exe, and cmd.exe misreads a path with a space and any of & < > ( ) @ ^ | % !. Install Node.js in a folder without those characters, then rerun setup.`,
    };
  }
  return { command: windowsShell(node.env), args: ["/c", ...args] };
}

/** The command and args inside a `cmd /c` wrapper, so an entry reads the same with or without one. */
function unwrapCmd(entry: { command?: unknown; args?: unknown }): { command?: unknown; args?: unknown } {
  const args = Array.isArray(entry.args) ? (entry.args as unknown[]) : undefined;
  const program = typeof entry.command === "string" ? entry.command.split(/[\\/]/).pop()! : "";
  if (/^cmd(\.exe)?$/i.test(program) && args && args.length >= 2 && typeof args[0] === "string" && /^\/c$/i.test(args[0])) return { command: args[1], args: args.slice(2) };
  return entry;
}

/** The Node binary and CLI entry script a launcher runs, with any Windows `cmd /c` wrapper removed. */
export function launcherTarget(launcher: Launcher): { node: string; script: string } | undefined {
  const unwrapped = unwrapCmd(launcher);
  const node = typeof unwrapped.command === "string" ? unwrapped.command : undefined;
  const script = Array.isArray(unwrapped.args) && typeof unwrapped.args[0] === "string" ? unwrapped.args[0] : undefined;
  return node && script ? { node, script } : undefined;
}

/** Whether `root` is an installed package, in a node_modules folder, rather than a checkout. */
function installed(root: string): boolean {
  return root.split(/[\\/]/).includes("node_modules");
}

/**
 * How agents start the server. A copy of this package that setup keeps in a per-user folder, started
 * with Node by full path, when this package is installed: from npx's cache, bunx's folder in /tmp, a
 * project's node_modules, or a global install. Those can go away, and npx at server start would read the
 * .npmrc of the repo the agent has open, which can name the code that runs. A checkout, such as a
 * clone someone builds, runs where it is (`local`), so a rebuild takes effect on the next start.
 */
export function resolveLauncher(mode: LauncherMode = "auto", node: NodeInstall = thisNode(), place: { home: string; realHome: boolean } = { home: node.home, realHome: true }): Launcher {
  const root = packageRoot();
  const command = stableNodePath(node);
  const placeBase = copyBase(place.home, place.realHome, node.platform, node.env);
  const realBase = copyBase(node.home, true, node.platform, node.env);
  const inManagedCopy = isCopy(root) || isManagedCopyDir(root, placeBase, node.platform) || isManagedCopyDir(root, realBase, node.platform);
  if (mode === "copy" || (mode === "auto" && (installed(root) || inManagedCopy))) {
    const dir = (node.platform === "win32" ? win32.join : posix.join)(placeBase, packageVersion());
    const script = (node.platform === "win32" ? win32.join : posix.join)(dir, "dist", "cli.js");
    const built = forPlatform({ command, args: [script, "mcp"] }, node);
    const damagedRunningCopy =
      inManagedCopy && (!isCopy(root) || !copyHasValidHash(root) || copyChanged(root))
        ? `The installed copy at ${root} has changed or is incomplete, so it cannot repair itself. Run npx verifyanything@latest setup from your home folder to reinstall.`
        : undefined;
    return { kind: "copy", ...built, problem: built.problem ?? damagedRunningCopy, copy: { root, base: placeBase, dir } };
  }
  return { kind: "local", ...forPlatform({ command, args: [join(root, "dist", "cli.js"), "mcp"] }, node) };
}

export interface SetupContext {
  home: string;
  /** False when running against a stand-in home, so real binaries on PATH are ignored. */
  realHome: boolean;
  launcher: Launcher;
}

/**
 * The home setup acts on: --home, then VA_HOME, then the real one. An empty --home is a mistake, and an
 * empty VA_HOME counts as unset; either would make the current folder the home. A folder that does not
 * exist is refused, so a typo never becomes a new home. A path that is the real home, however it is
 * spelled, is the real home, so CODEX_HOME, CLAUDE_CONFIG_DIR, and GEMINI_CLI_HOME still apply.
 */
export function resolveHome(given?: string): { home: string; realHome: boolean } {
  if (given === "") throw new Error("--home needs a folder, such as --home /tmp/test-home. Leave it out to use your home folder.");
  const from = given !== undefined ? "--home" : process.env.VA_HOME ? "VA_HOME" : undefined;
  if (!from) return { home: homedir(), realHome: true };
  const home = resolve(given ?? process.env.VA_HOME!);
  let folder = false;
  try {
    folder = statSync(home).isDirectory();
  } catch {
    // Missing, or not readable: not a home setup can use.
  }
  if (!folder) throw new Error(`No folder at ${home}, which ${from} names. Fix the path, or ${from === "VA_HOME" ? "unset VA_HOME" : "leave out --home"} to use your home folder.`);
  const nativeReal = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return realpathOr(p);
    }
  };
  const realHomePath = nativeReal(homedir());
  const givenHomePath = nativeReal(home);
  const real = process.platform === "win32" ? givenHomePath.toLowerCase() === realHomePath.toLowerCase() : givenHomePath === realHomePath;
  return { home: real ? homedir() : home, realHome: real };
}

export function makeContext(opts: { home?: string; launcher?: LauncherMode } = {}): SetupContext {
  const place = resolveHome(opts.home);
  return { ...place, launcher: resolveLauncher(opts.launcher, thisNode(), place) };
}

interface DisabledInfo {
  /** Short label shown in parentheses in `va doctor` (e.g. "enabled = false", "listed in mcp.excluded"). */
  reason: string;
  /** Message shown when explicit `va setup --mcp` is blocked. */
  setupMessage: string;
  /** Remedy line shown by `va doctor` (when omitted, `formatDoctor` uses the Codex default). */
  doctorHint?: string;
}

type Registration =
  | { state: "none"; disabled?: DisabledInfo }
  | { state: "ours"; entry: unknown; disabled?: DisabledInfo }
  | { state: "foreign"; entry: unknown; disabled?: DisabledInfo }
  | { state: "unreadable"; error: string }
  | { state: "uneditable"; error: string };

interface ClientDef {
  id: ClientId;
  label: string;
  configPath(ctx: SetupContext): string;
  skillRoot(ctx: SetupContext): string;
  format: "json" | "toml";
  /** JSON path to the servers map. */
  serversKey?: string;
  /** Whether trailing commas are valid in this JSON config (default true; Gemini CLI rejects them). */
  allowTrailingComma?: boolean;
  bin?: string;
  detectPaths(ctx: SetupContext): string[];
  entry(launcher: Launcher): unknown;
}

/**
 * The folder an agent's own variable names, such as $CODEX_HOME, on the real home only. A stand-in
 * home ignores it, so a test with --home never touches the config of the person running it.
 */
function envDir(ctx: SetupContext, name: "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "GEMINI_CLI_HOME"): string | undefined {
  const dir = process.env[name];
  return ctx.realHome && dir ? resolve(dir) : undefined;
}

/** The agent variables that are set but ignored because setup acts on a stand-in home. */
export function ignoredAgentVariables(ctx: SetupContext): string[] {
  return ctx.realHome ? [] : (["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"] as const).filter((name) => process.env[name]);
}

/** Where Claude Code keeps its files: $CLAUDE_CONFIG_DIR, or ~/.claude with the config at ~/.claude.json. */
const claudeDir = (ctx: SetupContext): string => envDir(ctx, "CLAUDE_CONFIG_DIR") ?? join(ctx.home, ".claude");

/**
 * The file Claude Code keeps user MCP servers in, picked the way Claude Code 2.1.332 picks it: the
 * legacy <config dir>/.config.json when it has content, even when .claude.json in $CLAUDE_CONFIG_DIR or
 * the home exists too, and otherwise .claude.json. An empty legacy file counts only while nothing else
 * is there to read: it loses to a .claude.json that exists, and an empty read-only one is skipped.
 * Setup writes only to the file Claude Code reads now. Writing into an empty legacy file would give it
 * content, and Claude Code would switch to it and stop reading the person's .claude.json.
 */
function claudeConfig(ctx: SetupContext): string {
  const dir = claudeDir(ctx);
  const legacy = join(dir, ".config.json");
  const main = join(envDir(ctx, "CLAUDE_CONFIG_DIR") ?? ctx.home, ".claude.json");
  let l: Stats;
  try {
    l = statSync(legacy);
  } catch {
    return main;
  }
  if (!l.isFile() || (l.size === 0 && (l.mode & 0o222) === 0)) return main;
  let m: Stats | undefined;
  try {
    m = statSync(main);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || l.size === 0) return legacy;
  }
  // An empty, read-only .claude.json is a mask a sandbox left, which Claude Code skips.
  if (l.size === 0) return m!.isFile() && m!.size === 0 && (m!.mode & 0o222) === 0 && m!.nlink === 1 ? legacy : main;
  if (m && (!m.isFile() || m.size === 0)) return legacy;
  // On a file system that ignores case, the name must match exactly.
  try {
    if (!readdirSync(dir).includes(".config.json")) return main;
  } catch {
    // A folder Claude Code cannot list either: it keeps the legacy file.
  }
  return legacy;
}
/** Where Codex keeps its config and skills: $CODEX_HOME, or ~/.codex. */
const codexDir = (ctx: SetupContext): string => envDir(ctx, "CODEX_HOME") ?? join(ctx.home, ".codex");
/** Where Gemini CLI keeps its home folder: $GEMINI_CLI_HOME, or ~; its config and skills sit in <geminiHome>/.gemini. */
const geminiHome = (ctx: SetupContext): string => envDir(ctx, "GEMINI_CLI_HOME") ?? ctx.home;
const geminiDir = (ctx: SetupContext): string => join(geminiHome(ctx), ".gemini");

const CLIENTS: Record<ClientId, ClientDef> = {
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    configPath: claudeConfig,
    skillRoot: (ctx) => join(claudeDir(ctx), "skills"),
    format: "json",
    serversKey: "mcpServers",
    bin: "claude",
    detectPaths: (ctx) => [claudeDir(ctx), CLIENTS["claude-code"].configPath(ctx)],
    entry: (l) => ({ type: "stdio", command: l.command, args: l.args, env: {} }),
  },
  codex: {
    id: "codex",
    label: "Codex",
    configPath: (ctx) => join(codexDir(ctx), "config.toml"),
    skillRoot: (ctx) => join(codexDir(ctx), "skills"),
    format: "toml",
    bin: "codex",
    detectPaths: (ctx) => [codexDir(ctx)],
    entry: (l) => ({ command: l.command, args: l.args }),
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    configPath: (ctx) => join(ctx.home, ".cursor", "mcp.json"),
    skillRoot: (ctx) => join(ctx.home, ".cursor", "skills"),
    format: "json",
    serversKey: "mcpServers",
    bin: "cursor-agent",
    detectPaths: (ctx) => [join(ctx.home, ".cursor")],
    entry: (l) => ({ command: l.command, args: l.args }),
  },
  "gemini-cli": {
    id: "gemini-cli",
    label: "Gemini CLI",
    configPath: (ctx) => join(geminiDir(ctx), "settings.json"),
    skillRoot: (ctx) => join(geminiDir(ctx), "skills"),
    format: "json",
    serversKey: "mcpServers",
    allowTrailingComma: false,
    bin: "gemini",
    detectPaths: (ctx) => [geminiDir(ctx)],
    // Never write trust: true — let Gemini CLI prompt the user for tool trust as configured.
    entry: (l) => ({ command: l.command, args: l.args }),
  },
};

function jsonOpts(def: ClientDef): JsonEditOptions {
  return { allowTrailingComma: def.allowTrailingComma ?? true };
}

/** The folders each agent loads skills from, setup's own skill folder aside: for doctor to look for other skills. */
export function skillRoots(ctx: SetupContext): string[] {
  const roots = [...CLIENT_IDS.map((id) => CLIENTS[id].skillRoot(ctx)), join(ctx.home, ".agents", "skills")];
  const gAgents = join(geminiHome(ctx), ".agents", "skills");
  return roots.includes(gAgents) ? roots : [...roots, gAgents];
}

export function clientLabel(id: ClientId | "agents" | "server"): string {
  return id === "agents" ? "Other agents (~/.agents/skills)" : id === "server" ? "Verify Anything" : CLIENTS[id].label;
}

const NPX_SPEC_RE =
  /^verifyanything(?:@(?:[\^~]?v?\d+(?:\.(?:\d+|x)){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?|[a-z][a-z0-9-]*))?$/i;

function isRecognizedNpxArgs(args: string[]): boolean {
  if (args.length < 2 || args[args.length - 1] !== "mcp") return false;
  const rest = args.slice(0, -1);
  let i = 0;
  while (i < rest.length && (rest[i] === "-y" || rest[i] === "--yes")) i++;
  if (i !== rest.length - 1) return false;
  const spec = rest[i]!;
  if (/\.(?:tgz|tar\.gz|tar)$/i.test(spec)) return false;
  return NPX_SPEC_RE.test(spec);
}

const VERSIONED_COPY_CLI_RE = /[\\/]verifyanything[\\/]\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?[\\/]dist[\\/]cli\.js$/i;
const PACKAGE_CLI_RE = /[\\/]verifyanything[\\/]dist[\\/]cli\.js$/i;

function cliScriptManifestState(script: string): "ours" | "conflict" | "missing" {
  if (!(isAbsolute(script) || win32.isAbsolute(script)) || !/[\\/]dist[\\/]cli\.js$/i.test(script)) return "missing";
  const pkgRoot = script.replace(/[\\/]dist[\\/]cli\.js$/i, "");
  const manifest = join(pkgRoot, "package.json");
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { name?: unknown }).name === SERVER_NAME ? "ours" : "conflict";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "conflict";
  }
}

/**
 * Whether `script` is Verify Anything's `dist/cli.js`: verified by its adjacent `package.json`
 * when present (rejecting unrelated packages even inside a folder named `verifyanything`), or by
 * strict copy/package layout when the package has already been deleted.
 */
function isVerifyAnythingCliScript(script: string): boolean {
  if (!(isAbsolute(script) || win32.isAbsolute(script)) || !/[\\/]dist[\\/]cli\.js$/i.test(script)) return false;
  const manifestState = cliScriptManifestState(script);
  if (manifestState === "ours") return true;
  if (manifestState === "conflict") return false;
  const pkgRoot = script.replace(/[\\/]dist[\\/]cli\.js$/i, "");
  return isCopy(pkgRoot) || VERSIONED_COPY_CLI_RE.test(script) || PACKAGE_CLI_RE.test(script);
}

/** Exact normalized path comparison without resolving symlinks, so a handwritten symlink alias stays foreign. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const stripped = process.platform === "win32" ? stripWindowsPrefix(p) : p;
    const collapsed = process.platform === "win32" ? win32.normalize(stripped).replace(/\\/g, "/").toLowerCase() : resolve(stripped);
    return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  };
  return norm(a) === norm(b);
}

/**
 * Strict ownership check for Verify Anything MCP entries. Matches exact target entries, recognized
 * `node <verifyanything>/dist/cli.js mcp` / `npx -y verifyanything[@spec] mcp` forms, and setup's
 * own managed launcher path (`<copyBase>/bin/va mcp`). Arbitrary handwritten wrappers (including
 * bare `va mcp` or `/opt/team/bin/va mcp`) stay foreign unless replaced with `--mcp --force`.
 */
function isRecognizedPackageMcpCommand(entry: { command?: unknown; args?: unknown }, launcher: Launcher, managedPath?: string): boolean {
  const inner = unwrapCmd(entry);
  const cmd = typeof inner.command === "string" ? inner.command : undefined;
  const args = Array.isArray(inner.args) && inner.args.every((a): a is string => typeof a === "string") ? inner.args : undefined;
  if (!cmd || !args) return false;
  const base = cmd.split(/[\\/]/).pop() ?? "";
  // Reject any entry whose target dist/cli.js belongs to a conflicting package manifest, regardless of
  // executable basename (e.g. `nodejs`) and before the `sameEntry` shortcut (S36, S40).
  if (args.length === 2 && args[1] === "mcp" && cliScriptManifestState(args[0]!) === "conflict") return false;
  if (sameEntry(entry, { command: launcher.command, args: launcher.args })) return true;
  if (/^node(\.exe|\.cmd|\.bat)?$/i.test(base)) {
    if (args.length === 2 && args[1] === "mcp") {
      const targetInner = unwrapCmd(launcher);
      if (Array.isArray(targetInner.args) && targetInner.args[0] === args[0]) return true;
      return isVerifyAnythingCliScript(args[0]!);
    }
    if (args.length >= 2 && /[\\/]npx-cli\.js$/i.test(args[0]!)) {
      return isRecognizedNpxArgs(args.slice(1));
    }
    return false;
  }
  if (/^npx(\.cmd|\.bat|\.exe)?$/i.test(base)) {
    return isRecognizedNpxArgs(args);
  }
  // Legacy global-install entries wrote bare `verifyanything mcp` (no path separator). Any custom
  // path (e.g. `/opt/team/bin/verifyanything` or `/opt/team/bin/va`) or bare `va` stays foreign.
  if (/^verifyanything(?:\.cmd|\.exe)?$/i.test(cmd)) {
    return args.length === 1 && args[0] === "mcp";
  }
  if (managedPath && isAbsolutePathText(cmd) && samePath(cmd, managedPath) && inspectManagedLauncher(managedPath).state !== "foreign") {
    return args.length === 1 && args[0] === "mcp";
  }
  return false;
}

function isRecognizedRefreshEntry(def: ClientDef, entry: unknown, ctx: SetupContext): boolean {
  const fields = def.format === "json" ? ((entry ?? {}) as { command?: unknown; args?: unknown }) : parseTomlEntry(String(entry));
  return isRecognizedPackageMcpCommand(fields, ctx.launcher, managedLauncherPath(ctx.home, ctx.realHome));
}

/**
 * An entry is ours only when its command line is a recognized Verify Anything MCP launch shape.
 * Handwritten wrappers and unrelated servers stay foreign so neither setup nor uninstall modifies them.
 */
function isOurs(entry: { command?: unknown; args?: unknown }, ctx: SetupContext): boolean {
  return isRecognizedPackageMcpCommand(entry, ctx.launcher, managedLauncherPath(ctx.home, ctx.realHome));
}

// Codex config.toml is edited as text, so the person's comments and layout survive. scanToml reads just
// enough TOML to find setup's table and to see forms of mcp_servers it must not touch.
const TOML_KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const TOML_KEY_PATH = String.raw`${TOML_KEY}(?:\s*\.\s*${TOML_KEY})*`;
const TOML_HEADER = new RegExp(String.raw`^\s*(\[\[?)\s*(${TOML_KEY_PATH})\s*\]\]?\s*(?:#.*)?$`);
const TOML_KEY_LINE = new RegExp(String.raw`^\s*(${TOML_KEY_PATH})\s*=(.*)$`);

function tomlKeys(path: string): string[] {
  return [...path.matchAll(new RegExp(TOML_KEY, "g"))].map(([k]) => {
    if (k.startsWith("'")) return k.slice(1, -1);
    if (!k.startsWith('"')) return k;
    try {
      return JSON.parse(k) as string;
    } catch {
      return k.slice(1, -1);
    }
  });
}

/**
 * Where a multi-line string that `quote` opened ends in `text`, after its closing quotes, or -1 if it
 * goes on past this line. A basic string ("""), unlike a literal one ('''), skips escaped characters,
 * and up to two quotes just before the closing three belong to the string.
 */
function multilineEnd(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    if (quote === '"""' && text[i] === "\\") {
      i++;
      continue;
    }
    if (text.startsWith(quote, i)) {
      let end = i + 3;
      while (end < text.length && end - i < 5 && text[end] === quote[0]) end++;
      return end;
    }
  }
  return -1;
}

/**
 * Reads one line of a value: the [ and { brackets still open after it, starting from `depth`, and the
 * quotes of a multi-line string still open, if any. Strings and comments do not count, and a
 * multi-line string may open and close anywhere, inside an array too.
 */
function scanValue(text: string, depth: number, open?: string): { depth: number; open?: string } {
  let i = 0;
  if (open) {
    const end = multilineEnd(text, 0, open);
    if (end === -1) return { depth, open };
    i = end;
  }
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === "#") break;
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (text.startsWith(triple, i)) {
        const end = multilineEnd(text, i + 3, triple);
        if (end === -1) return { depth: Math.max(0, depth), open: triple };
        i = end - 1;
      } else {
        const close = c === '"' ? /(?:[^"\\]|\\.)*"/y : /[^']*'/y;
        close.lastIndex = i + 1;
        i = close.test(text) ? close.lastIndex - 1 : text.length;
      }
    } else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  return { depth: Math.max(0, depth) };
}

type TomlLineKind = "header" | "key" | "value" | "blank" | "comment";

interface TomlScan {
  lines: string[];
  kinds: TomlLineKind[];
  /** The key each key line sets, relative to its table. */
  keys: Map<number, string[]>;
  /**
   * Setup's [mcp_servers.verifyanything] table and its sub-tables, as [start, end) line indexes. The
   * table's own keys end at `main`, where its first sub-table starts.
   */
  block?: { start: number; main: number; end: number };
  /**
   * Sub-tables of setup's table that sit apart from the block, after another table or above setup's
   * table, as [start, end) line indexes. TOML allows that, and they belong to setup's entry all the same.
   */
  detached?: { start: number; end: number }[];
  /** Every [mcp_servers.verifyanything.*] sub-table, in the block or apart from it, by line. */
  subTables?: Map<number, string[]>;
  /** Why setup cannot edit this file safely, if it cannot. */
  problem?: string;
}

function scanToml(text: string): TomlScan {
  const lines = text.split("\n");
  const kinds: TomlLineKind[] = [];
  const keys = new Map<number, string[]>();
  const headers = new Map<number, { path: string[]; array: boolean }>();
  let table: string[] = [];
  let problem: string | undefined;
  let openString: string | undefined;
  let depth = 0;
  const underOurs = (path: string[]): boolean => path[0] === "mcp_servers" && path[1] === SERVER_NAME;
  for (let i = 0; i < lines.length; i++) {
    // In a CRLF file each line keeps its "\r", and "." in a pattern does not match it.
    const line = lines[i]!.replace(/\r$/, "");
    if (openString || depth > 0) {
      // Inside a multi-line string, array, or inline table: nothing here is a key or a header.
      kinds.push("value");
      ({ depth, open: openString } = scanValue(line, depth, openString));
      continue;
    }
    const header = TOML_HEADER.exec(line);
    if (header) {
      table = tomlKeys(header[2]!);
      headers.set(i, { path: table, array: header[1] === "[[" });
      kinds.push("header");
      continue;
    }
    const key = TOML_KEY_LINE.exec(line);
    if (key) {
      kinds.push("key");
      keys.set(i, tomlKeys(key[1]!));
      const full = [...table, ...keys.get(i)!];
      if (full.length === 1 && full[0] === "mcp_servers") problem ??= "sets mcp_servers as an inline table, so setup cannot add a table to it.";
      if (underOurs(full) && !underOurs(table)) problem ??= `defines mcp_servers.${SERVER_NAME} as an inline table or with dotted keys.`;
      ({ depth, open: openString } = scanValue(key[2]!, 0));
      continue;
    }
    kinds.push(/^\s*$/.test(line) ? "blank" : /^\s*#/.test(line) ? "comment" : "value");
  }
  const all = [...headers.entries()];
  const main = all.filter(([, h]) => !h.array && h.path.length === 2 && underOurs(h.path));
  if (all.some(([, h]) => h.array && (underOurs(h.path) || (h.path.length === 1 && h.path[0] === "mcp_servers")))) problem ??= "uses [[mcp_servers]] arrays of tables.";
  if (main.length > 1) problem ??= `defines [mcp_servers.${SERVER_NAME}] more than once.`;
  if (!main.length && all.some(([, h]) => underOurs(h.path))) problem ??= `has [mcp_servers.${SERVER_NAME}.*] tables but no [mcp_servers.${SERVER_NAME}] table, so Codex cannot load it.`;
  if (problem || !main.length) return { lines, kinds, keys, problem };
  // A table runs from its header to the next header. Blank lines and comments just above the next
  // header belong to that table.
  const tableEnd = (start: number, belongs: (path: string[]) => boolean): number => {
    let next = start + 1;
    while (next < lines.length && !(headers.has(next) && !belongs(headers.get(next)!.path))) next++;
    let end = next;
    while (end > start + 1 && (kinds[end - 1] === "blank" || kinds[end - 1] === "comment")) end--;
    return end;
  };
  const start = main[0]![0];
  const end = tableEnd(start, underOurs);
  const subs = all.filter(([i, h]) => i !== start && underOurs(h.path));
  const inBlock = new Set(subs.filter(([i]) => i > start && i < end).map(([i]) => i));
  const own = Math.min(end, ...inBlock);
  const detached: { start: number; end: number }[] = [];
  for (const [i] of subs) {
    if (inBlock.has(i) || detached.some((d) => i < d.end)) continue;
    // Sub-tables right after this one go with it.
    detached.push({ start: i, end: tableEnd(i, (path) => underOurs(path) && path.length > 2) });
  }
  const subTables = new Map(subs.map(([i, h]) => [i, h.path.slice(2)]));
  return { lines, kinds, keys, block: { start, main: own, end }, detached, subTables };
}

function readRegistration(def: ClientDef, ctx: SetupContext): Registration {
  const path = def.configPath(ctx);
  if (!existsSync(path)) {
    const disabled = def.id === "gemini-cli" ? geminiDisabledInfo(ctx, path, undefined) : undefined;
    return { state: "none", disabled };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { state: "unreadable", error: (e as Error).message };
  }
  if (def.format === "json") {
    const config = readJsonConfig(text, jsonOpts(def));
    if (config.problem) return { state: "unreadable", error: config.problem };
    const found = findServer(config.root, def.serversKey!, SERVER_NAME);
    if ("problem" in found) return { state: "uneditable", error: found.problem };
    const disabled = def.id === "gemini-cli" ? geminiDisabledInfo(ctx, path, config.root) : undefined;
    if (!found.entry) return { state: "none", disabled };
    const entry = nodeValue(found.entry);
    const fields = typeof entry === "object" && entry !== null ? (entry as { command?: unknown; args?: unknown }) : {};
    return isOurs(fields, ctx) ? { state: "ours", entry, disabled } : { state: "foreign", entry, disabled };
  }
  const scan = scanToml(text);
  if (scan.problem) return { state: "uneditable", error: scan.problem };
  const block = scan.block;
  if (!block) return { state: "none" };
  // Only the table's own keys: a sub-table such as [mcp_servers.verifyanything.env] may hold any key.
  const body = scan.lines.slice(block.start, block.main).join("\n");
  return isOurs(parseTomlEntry(body), ctx)
    ? {
        state: "ours",
        entry: body,
        disabled: turnedOffToml(body)
          ? {
              reason: "enabled = false",
              setupMessage: `${path} has enabled = false in [mcp_servers.${SERVER_NAME}], so ${def.label} will not start the server. Setup keeps the settings you added, so it leaves that line alone. Delete it, or set it to true, then rerun setup.`,
            }
          : undefined,
      }
    : { state: "foreign", entry: body };
}

function normalizeGeminiServerName(name: string): string {
  return name.trim().toLowerCase();
}

/** Reads Gemini CLI's persistent enablement file (`<geminiDir>/mcp-server-enablement.json`) and checks whether verifyanything is disabled. */
function geminiEnablementDisabled(ctx: SetupContext): { path: string; disabled: boolean } {
  const file = join(geminiDir(ctx), "mcp-server-enablement.json");
  if (!existsSync(file)) return { path: file, disabled: false };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { path: file, disabled: false };
    const map = parsed as Record<string, unknown>;
    const check = (entry: unknown): boolean => Boolean(entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).enabled === false);
    if (Object.prototype.hasOwnProperty.call(map, SERVER_NAME)) {
      return { path: file, disabled: check(map[SERVER_NAME]) };
    }
    for (const [k, v] of Object.entries(map)) {
      if (normalizeGeminiServerName(k) === SERVER_NAME && check(v)) {
        return { path: file, disabled: true };
      }
    }
  } catch {
    // Gemini CLI falls back to empty enablement state when the file cannot be read or parsed.
  }
  return { path: file, disabled: false };
}

/**
 * Checks Gemini CLI's MCP disablement sources:
 * - `mcp.excluded` in settings.json (normalized name match, matching Gemini's enablement manager)
 * - `mcp.allowed` in settings.json (exact match required; empty `[]` and whitespace/case-only matches are flagged as ambiguous)
 * - `mcp-server-enablement.json` (`{ verifyanything: { enabled: false } }`)
 */
function geminiDisabledInfo(ctx: SetupContext, settingsPath: string, root: Node | undefined): DisabledInfo | undefined {
  let excluded = false;
  let notAllowed = false;
  let emptyAllowed = false;
  let ambiguousAllowed = false;
  if (root) {
    const val = nodeValue(root);
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const mcp = (val as Record<string, unknown>).mcp;
      if (mcp && typeof mcp === "object" && !Array.isArray(mcp)) {
        const cfg = mcp as Record<string, unknown>;
        if (Array.isArray(cfg.excluded)) {
          excluded = cfg.excluded.some((x) => typeof x === "string" && normalizeGeminiServerName(x) === SERVER_NAME);
        }
        if (Array.isArray(cfg.allowed)) {
          if (cfg.allowed.length === 0) {
            emptyAllowed = true;
          } else if (!cfg.allowed.includes(SERVER_NAME)) {
            if (cfg.allowed.some((x) => typeof x === "string" && normalizeGeminiServerName(x) === SERVER_NAME)) {
              ambiguousAllowed = true;
            } else {
              notAllowed = true;
            }
          }
        }
      }
    }
  }
  const enablement = geminiEnablementDisabled(ctx);
  const enablementDisabled = enablement.disabled;

  const reasons: string[] = [];
  if (enablementDisabled) reasons.push("disabled in mcp-server-enablement.json");
  if (excluded) reasons.push("listed in mcp.excluded");
  if (emptyAllowed) reasons.push("mcp.allowed is empty ([])");
  else if (ambiguousAllowed) reasons.push("mcp.allowed lists verifyanything with different case or whitespace");
  else if (notAllowed) reasons.push("not listed in mcp.allowed");
  if (!reasons.length) return undefined;

  const reason = reasons.join("; ");
  const definitelyBlocked = enablementDisabled || excluded || notAllowed;
  const allowNote = "listing a server in mcp.allowed authorizes Gemini CLI to create automatic allow rules for its tools";

  const setupCauses: string[] = [];
  if (enablementDisabled) setupCauses.push(`${enablement.path} disables "${SERVER_NAME}" (enabled: false)`);
  if (excluded) setupCauses.push(`${settingsPath} lists "${SERVER_NAME}" in mcp.excluded`);
  if (emptyAllowed) setupCauses.push(`${settingsPath} sets mcp.allowed to an empty list ([]) (which blocks "${SERVER_NAME}" in Gemini CLI's enablement checks, while empty allowlists are handled inconsistently across Gemini CLI)`);
  else if (ambiguousAllowed) setupCauses.push(`${settingsPath} lists "${SERVER_NAME}" in mcp.allowed with different case or surrounding whitespace (which Gemini CLI's server manager may reject)`);
  else if (notAllowed) setupCauses.push(`${settingsPath} sets mcp.allowed without "${SERVER_NAME}"`);

  const setupSteps: string[] = [];
  const doctorSteps: string[] = [];
  if (enablementDisabled) {
    setupSteps.push(`run \`gemini mcp enable ${SERVER_NAME}\` (or update ${enablement.path})`);
    doctorSteps.push(`Run \`gemini mcp enable ${SERVER_NAME}\` (or update ${enablement.path})`);
  }
  if (excluded) {
    setupSteps.push(`review mcp.excluded in ${settingsPath} and remove "${SERVER_NAME}" if you want to enable it`);
    doctorSteps.push(`Review mcp.excluded in ${settingsPath} and remove "${SERVER_NAME}" if you want to enable it`);
  }
  if (emptyAllowed) {
    setupSteps.push(`review your mcp.allowed policy in ${settingsPath} (${allowNote}) and update it to reflect the policy you want`);
    doctorSteps.push(`Review your mcp.allowed policy in ${settingsPath} (${allowNote}) and update it to reflect the policy you want`);
  } else if (ambiguousAllowed) {
    setupSteps.push(`review your mcp.allowed policy in ${settingsPath} (${allowNote}) and use the exact name "${SERVER_NAME}" if you want to enable it`);
    doctorSteps.push(`Review your mcp.allowed policy in ${settingsPath} (${allowNote}) and use the exact name "${SERVER_NAME}" if you want to enable it`);
  } else if (notAllowed) {
    setupSteps.push(`review your mcp.allowed policy in ${settingsPath} (${allowNote}) and add "${SERVER_NAME}" if you want to enable it`);
    doctorSteps.push(`Review your mcp.allowed policy in ${settingsPath} (${allowNote}) and add "${SERVER_NAME}" if you want to enable it`);
  }

  const effect = definitelyBlocked
    ? "so Gemini CLI will not start the server."
    : emptyAllowed
      ? "so Gemini CLI's enablement checks treat it as disabled."
      : "so Gemini CLI may not start the server.";
  const setupMessage = `${setupCauses.join("; ")}, ${effect} Setup leaves your Gemini CLI MCP policy and enablement state alone. ${setupSteps.map((s, i) => (i === 0 ? s[0]!.toUpperCase() + s.slice(1) : s)).join("; ")}, then rerun setup.`;

  const doctorLead = definitelyBlocked
    ? "Gemini CLI will not start it."
    : emptyAllowed
      ? `Gemini CLI's enablement checks block it because mcp.allowed is empty ([]) in ${settingsPath} (empty allowlists are handled inconsistently across Gemini CLI).`
      : `mcp.allowed in ${settingsPath} lists "${SERVER_NAME}" with different case or surrounding whitespace, which Gemini CLI's server manager may reject.`;
  const doctorHint = `${doctorLead} ${doctorSteps.join(". ")}, then restart Gemini CLI.`;

  return { reason, setupMessage, doctorHint };
}

/** Whether setup's entry tells Codex not to start it: `enabled = false` in the Codex table. */
function turnedOffToml(entry: string): boolean {
  const scan = scanToml(entry);
  for (const [i, key] of scan.keys) {
    if (key.length !== 1 || key[0] !== "enabled") continue;
    const value = TOML_KEY_LINE.exec(scan.lines[i]!.replace(/\r$/, ""))![2]!;
    return /^\s*false\s*(?:#.*)?$/.test(value);
  }
  return false;
}

function hashDir(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string, prefix: string): void => {
    for (const name of readdirSync(d).sort()) {
      if (name === MARKER) continue;
      const abs = join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      // A link counts by what it says, not what it points at: a dangling link or a loop has no content to read.
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) h.update(rel).update("\0link\0").update(readlinkSync(abs)).update("\0");
      else if (st.isDirectory()) walk(abs, rel);
      else h.update(rel).update("\0").update(readFileSync(abs)).update("\0");
    }
  };
  walk(dir, "");
  return h.digest("hex");
}

export function bundledSkillDir(): string {
  return join(packageRoot(), "skill", SKILL_NAME);
}

/** `edited`: the folder no longer holds what setup copied in, so it has the person's changes. */
type SkillState = { state: "none" } | { state: "ours"; current: boolean; edited: boolean } | { state: "foreign" };

function readMarker(dir: string): { version?: unknown; hash?: unknown; launcher?: unknown; node?: unknown; script?: unknown } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, MARKER), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { version?: unknown; hash?: unknown; launcher?: unknown; node?: unknown; script?: unknown })
      : {};
  } catch {
    return {};
  }
}

/** Whether anything is at `path`, a link that points nowhere included. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function skillState(dest: string): SkillState {
  if (!present(dest)) return { state: "none" };
  // Setup never makes a link, so a link there is the person's, wherever it points.
  if (lstatSync(dest).isSymbolicLink() || !existsSync(join(dest, MARKER))) return { state: "foreign" };
  const src = bundledSkillDir();
  let here: string;
  try {
    here = hashDir(dest);
  } catch {
    // A file setup cannot read: the folder is not what setup copied in, and may hold the person's work.
    return { state: "ours", current: false, edited: true };
  }
  const current = existsSync(src) && hashDir(src) === here;
  // What setup copied in: the hash its marker records, or for a legacy marker without a hash,
  // the version string it recorded. An invalid/corrupt marker on a changed skill counts as edited
  // so setup never discards user edits without --force and a backup.
  const marker = readMarker(dest);
  const edited =
    !current &&
    (typeof marker.hash === "string" && marker.hash !== ""
      ? marker.hash !== here
      : typeof marker.version === "string" && marker.version !== ""
        ? marker.version === packageVersion()
        : true);
  return { state: "ours", current, edited };
}

/**
 * Where setup keeps a skill folder that holds the person's work when it replaces it: next to the
 * skills folder, not in it, so agents do not load the copy as a second skill.
 */
function skillBackupPath(dest: string): string {
  const root = dirname(dest);
  return join(dirname(root), `${basename(root)}.${basename(dest)}.va.backup`);
}

/**
 * Moves a folder, or a link to one. A relative link is rewritten so it still points at the same
 * folder from its new place, so a moved link can be moved back and read the same.
 */
function moveEntry(from: string, to: string): void {
  if (!lstatSync(from).isSymbolicLink()) {
    renameSync(from, to);
    return;
  }
  const text = readlinkSync(from);
  // The system reads a relative link from the folder it really sits in, which may be behind a link itself.
  const target = resolve(realpathOr(dirname(from)), text);
  symlinkSync(isAbsolute(text) ? text : relative(realpathOr(dirname(to)), target) || ".", to, "dir");
  unlinkSync(from);
}

/**
 * Whether the backup is a copy of setup's skill with the person's edits, which stays where it is, rather
 * than their own folder, which uninstall puts back. A link is always theirs, wherever it points.
 */
function isEditedCopy(backup: string): boolean {
  return !lstatSync(backup).isSymbolicLink() && existsSync(join(backup, MARKER));
}

/**
 * The places a work folder can go: a folder setup builds a new copy in, or moves an old copy to before
 * deleting it. The first sits next to the real skills folder, which may be behind a link, so agents
 * never load a half-built or half-deleted skill there. The second, inside the skills folder, is for a
 * skills folder the person can write to under one they cannot. Each name carries this run's process
 * id, so runs at the same time never share one, and each place is on the skills folder's file system.
 */
function skillWorkDirs(dest: string, kind: "tmp" | "old"): [string, string] {
  const root = realpathOr(dirname(dest));
  const tag = `va.${kind}-${process.pid}-${randomBytes(4).toString("hex")}`;
  return [join(dirname(root), `${basename(root)}.${basename(dest)}.${tag}`), join(root, `${basename(dest)}.${tag}`)];
}

/** Errors that send a work folder inside the skills folder: the folder above cannot be written, or is another file system. */
const USE_INSIDE = new Set(["EACCES", "EPERM", "EROFS", "EXDEV"]);

/** Whether the skills folder is its own mount point, so the folder above it is another file system. */
function skillsMounted(dest: string): boolean {
  const root = realpathOr(dirname(dest));
  try {
    return statSync(root).dev !== statSync(dirname(root)).dev;
  } catch {
    return false;
  }
}

/**
 * Makes a work folder next to the skills folder, or inside it when the folder above cannot be used
 * (or would sit outside a stand-in home). Only this account can open it, so no one else can put
 * files or links in the copy while setup builds it.
 */
function makeWorkDir(dest: string, stayInside?: string): string {
  const [outside, inside] = skillWorkDirs(dest, "tmp");
  if (skillsMounted(dest) || (stayInside && !sameOrWithin(stayInside, dirname(outside)))) {
    mkdirSync(inside, { mode: 0o700 });
    return inside;
  }
  try {
    mkdirSync(outside, { mode: 0o700 });
    return outside;
  } catch (e) {
    if (!USE_INSIDE.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
    mkdirSync(inside, { mode: 0o700 });
    return inside;
  }
}

/** Moves `dir` aside to a work folder, next to the skills folder or inside it, and returns where it went. */
function moveAside(dir: string, dest: string, stayInside?: string): string {
  const [outside, inside] = skillWorkDirs(dest, "old");
  if (skillsMounted(dest) || (stayInside && !sameOrWithin(stayInside, dirname(outside)))) {
    renameSync(dir, inside);
    return inside;
  }
  try {
    renameSync(dir, outside);
    return outside;
  } catch (e) {
    if (!USE_INSIDE.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
    renameSync(dir, inside);
    return inside;
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Work folders a killed run left for `dest`, in either place: from a process that is gone, or from
 * this one, which holds none between actions. Their names say they are setup's, even once a delete
 * took the marker. When `stayInside` is set (stand-in homes), never scan outside `stayInside`.
 */
function staleWorkDirs(dest: string, stayInside?: string): string[] {
  const root = realpathOr(dirname(dest));
  const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tail = String.raw`\.va\.(?:tmp|old)-(\d+)-[0-9a-f]{8}$`;
  const candidates: [string, RegExp][] = [
    [dirname(root), new RegExp(`^${esc(basename(root))}\\.${esc(basename(dest))}${tail}`)],
    [root, new RegExp(`^${esc(basename(dest))}${tail}`)],
  ];
  const places = stayInside ? candidates.filter(([dir]) => sameOrWithin(stayInside, dir)) : candidates;
  return places.flatMap(([dir, pattern]) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const pid = Number(pattern.exec(name)?.[1] ?? NaN);
      return Number.isNaN(pid) || (pid !== process.pid && running(pid)) ? [] : [join(dir, name)];
    });
  });
}

/** Deletes a folder by moving it aside first, so a kill partway through never leaves part of it at `dir`. */
function removeDirAside(dir: string, dest: string, stayInside?: string): void {
  rmSync(moveAside(dir, dest, stayInside), { recursive: true, force: true });
}

/**
 * Renames the new copy into place, moving whatever is there aside first. Another run may put its own
 * copy there in between, so try a few times; each rename is whole, so `dest` is always a full copy or
 * nothing.
 */
function renameIntoPlace(tmp: string, dest: string, stayInside?: string): void {
  const old: string[] = [];
  for (let attempt = 0; ; attempt++) {
    if (existsSync(dest)) {
      try {
        old.push(moveAside(dest, dest, stayInside));
      } catch (e) {
        // Another run moved it first.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    try {
      renameSync(tmp, dest);
      break;
    } catch (e) {
      if (attempt >= 4 || !["ENOTEMPTY", "EEXIST", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  }
  for (const d of old) rmSync(d, { recursive: true, force: true });
}

/** Whether replacing the skill folder would delete the person's work: their own folder, or their edits. */
function holdsWork(st: SkillState): boolean {
  return st.state === "foreign" || (st.state === "ours" && st.edited);
}

export interface ClientStatus {
  id: ClientId;
  label: string;
  detected: boolean;
  detectedBy?: string;
  configPath: string;
  registration: Registration["state"];
  registrationError?: string;
  skillPath: string;
  skill: SkillState["state"];
  skillCurrent?: boolean;
  /** Setup's skill folder has changes made after setup installed it. */
  skillEdited?: boolean;
  /** The registered command or script, when setup's entry names one that no longer exists. */
  commandMissing?: string;
  /** The copy of this package setup's entry starts, when it is a symlink, writable by others, missing its marker, or changed. */
  copyChanged?: string;
  /** The specific integrity or permission issue on `copyChanged`. */
  copyProblem?: ManagedCopyProblem;
  /** Human-readable detail for `copyProblem` (e.g. which path other users can change). */
  copyProblemReason?: string;
  /** Setup's entry is there, but turned off, so the agent will not start the server. */
  disabled?: boolean;
  /** Why the agent will not start (or blocks) the registered MCP entry (e.g. "enabled = false", "listed in mcp.excluded"). */
  disabledReason?: string;
  /** Actionable doctor remedy for `disabledReason` when different from Codex's default. */
  disabledHint?: string;
  /** Another skill directory that takes precedence over `skillPath` for this agent (e.g. ~/.agents/skills for Gemini CLI). */
  skillShadowedBy?: string;
  /** Whether the shadowing skill directory is a current, outdated, or edited setup copy, or foreign. */
  skillShadowState?: "ours-current" | "ours-outdated" | "ours-edited" | "foreign";
  /**
   * A bare command, such as npx, that is not in the system folders an app opened from the Dock or a
   * desktop menu searches. A terminal finds it; such an app may not.
   */
  commandOffSystemPath?: string;
  /**
   * Setup's entry starts the server through npx, as older versions of setup wrote it. npx reads the
   * .npmrc of the repo the agent has open, so that repo can choose the code that runs as the server.
   */
  throughNpx?: boolean;
  /** True when the entry is a recognized setup MCP launch command eligible for automatic default refresh. */
  refreshableMcp?: boolean;
}

/** The folders an app opened outside a terminal searches for a bare command (the macOS Dock's PATH). */
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

function offSystemPath(def: ClientDef, entry: unknown): string | undefined {
  if (process.platform === "win32") return undefined;
  const { command } = def.format === "json" ? ((entry ?? {}) as { command?: unknown }) : parseTomlEntry(String(entry));
  if (typeof command !== "string" || isAbsolute(command) || command.includes("/")) return undefined;
  return SYSTEM_PATH.some((dir) => existsSync(join(dir, command))) ? undefined : command;
}

/** Whether setup's entry starts the server through npx: npx itself, or npm's npx-cli.js run by Node. */
function runsNpx(def: ClientDef, entry: unknown): boolean {
  const { command, args } = unwrapCmd(def.format === "json" ? ((entry ?? {}) as { command?: unknown; args?: unknown }) : parseTomlEntry(String(entry)));
  if (typeof command === "string" && /^npx(\.cmd|\.bat|\.exe)?$/i.test(command.split(/[\\/]/).pop()!)) return true;
  return Array.isArray(args) && args.some((a) => typeof a === "string" && /[\\/]npx-cli\.js$/i.test(a));
}

/** The command and script setup's entry runs, if one of them is a path that is gone. */
function missingCommand(def: ClientDef, entry: unknown, ctx: SetupContext): string | undefined {
  // Through `cmd /c` on Windows, the command that matters is the one cmd.exe starts.
  const { command, args } = unwrapCmd(def.format === "json" ? ((entry ?? {}) as { command?: unknown; args?: unknown }) : parseTomlEntry(String(entry)));
  const absolute = (p: string): boolean => (process.platform === "win32" ? win32.isAbsolute(p) : isAbsolute(p));
  if (typeof command === "string") {
    if (absolute(command) ? !existsSync(command) : ctx.realHome && !which(command)) return command;
  }
  const script = Array.isArray(args) ? args[0] : undefined;
  if (typeof script === "string" && absolute(script) && /\.[cm]?js$/.test(script) && !existsSync(script)) return script;
  return undefined;
}

interface CopyIssue {
  dir: string;
  kind: ManagedCopyProblem;
  reason: string;
}

/** The copy setup made that the entry's script is in, when that copy is a symlink, writable by others, missing its marker, or changed. */
function changedCopy(def: ClientDef, entry: unknown, checked: Map<string, CopyIssue | null>, ctx: SetupContext, missing?: string): CopyIssue | undefined {
  const { args } = unwrapCmd(def.format === "json" ? ((entry ?? {}) as { args?: unknown }) : parseTomlEntry(String(entry)));
  const script = Array.isArray(args) ? args[0] : undefined;
  if (typeof script !== "string" || !(process.platform === "win32" ? win32.isAbsolute(script) : isAbsolute(script))) return undefined;
  if (missing && missing !== script) return undefined;
  const dir = dirname(dirname(script));
  if (missing === script && !present(dir)) return undefined;
  if (!checked.has(dir)) {
    const check = inspectManagedCopy(dir, copyBase(ctx.home, ctx.realHome));
    checked.set(dir, check.managed && !check.ok ? { dir, kind: check.kind, reason: check.reason } : null);
  }
  const issue = checked.get(dir) ?? undefined;
  if (!issue) return undefined;
  if (missing === script && issue.kind === "changed") return undefined;
  return issue;
}

/** Unquotes a single-line YAML scalar value (stripping matching quotes and any trailing `#` comment). */
function yamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(trimmed);
    if (m) {
      try {
        return (JSON.parse(`"${m[1]!}"`) as string).trim();
      } catch {
        return m[1]!.trim();
      }
    }
  }
  if (trimmed.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(trimmed);
    if (m) return m[1]!.replace(/''/g, "'").trim();
  }
  // Reject unquoted YAML flow collections (`[a, b]`, `{k: v}`): they are not scalar strings (S16).
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return "";
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/**
 * Checks whether `skillFile` is a readable regular file with YAML frontmatter that Gemini CLI's
 * skill loader accepts for `verify-anything` (both `name: verify-anything` and a non-empty `description`).
 */
function hasValidGeminiSkillFrontmatter(skillFile: string): boolean {
  let st;
  try {
    st = statSync(skillFile);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size > 256 * 1024) return false;
  let text: string;
  try {
    text = readFileSync(skillFile, "utf8");
  } catch {
    return false;
  }
  const clean = text.replace(/^\uFEFF/, "");
  const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean);
  if (!fm) return false;
  const lines = fm[1]!.split(/\r?\n/);
  const readIndentedValue = (startIndex: number, blockScalar: boolean): string => {
    const parts: string[] = [];
    for (let j = startIndex + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (/^[ \t]*$/.test(next)) continue;
      if (!/^[ \t]+/.test(next)) break;
      if (blockScalar) {
        if (next.trim().length > 0) parts.push(next.trim());
        continue;
      }
      const t = next.trim();
      if (t.startsWith("#")) continue;
      if (/^-[ \t]/.test(t) || /^[A-Za-z0-9_-]+[ \t]*:(?:[ \t]|$)/.test(t) || /^[[{]/.test(t)) return "";
      const val = yamlScalar(t);
      if (val) parts.push(val);
    }
    return parts.join(" ").trim();
  };
  let name: string | undefined;
  let hasDescription = false;
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const key = m[1]!;
    const rest = m[2]!.trim();
    const isBlockScalar = /^[>|][-+]?(?:\s+#.*)?$/.test(rest);
    const startsFlow = /^[[{]/.test(rest);
    if (key === "name") {
      if (isBlockScalar) {
        name = readIndentedValue(i, true);
      } else if (startsFlow) {
        name = undefined;
      } else {
        const inline = yamlScalar(rest);
        name = inline || readIndentedValue(i, false);
      }
    } else if (key === "description") {
      if (isBlockScalar) {
        if (readIndentedValue(i, true).length > 0) hasDescription = true;
      } else if (!startsFlow && (yamlScalar(rest).length > 0 || readIndentedValue(i, false).length > 0)) {
        hasDescription = true;
      }
    }
  }
  return name === SKILL_NAME && hasDescription;
}

/** Returns `<geminiHome>/.agents/skills/verify-anything` and its state when it validly shadows Gemini CLI's `.gemini/skills/verify-anything`. */
function geminiSkillShadow(
  ctx: SetupContext,
  skillPath: string,
): { path: string; state: "ours-current" | "ours-outdated" | "ours-edited" | "foreign" } | undefined {
  const shared = join(geminiHome(ctx), ".agents", "skills", SKILL_NAME);
  const sharedFile = join(shared, "SKILL.md");
  const ownFile = join(skillPath, "SKILL.md");
  if (!hasValidGeminiSkillFrontmatter(sharedFile)) return undefined;
  if (realpathAncestors(shared) === realpathAncestors(skillPath)) return undefined;
  if (existsSync(ownFile) && realpathAncestors(sharedFile) === realpathAncestors(ownFile)) return undefined;
  const st = skillState(shared);
  const state = st.state === "ours" ? (st.current ? "ours-current" : st.edited ? "ours-edited" : "ours-outdated") : "foreign";
  return { path: shared, state };
}

/** Each agent's entry and skill. `checkCopies` also hashes the copy each entry starts, which reads every file in it, so only doctor asks. */
export function clientStatus(ctx: SetupContext, opts: { checkCopies?: boolean } = {}): ClientStatus[] {
  // Agents usually start the same copy, so each is hashed once.
  const checked = new Map<string, CopyIssue | null>();
  return CLIENTS_LIST().map((def) => {
    const path = def.detectPaths(ctx).find((p) => existsSync(p));
    const bin = ctx.realHome && def.bin ? which(def.bin) : undefined;
    const reg = readRegistration(def, ctx);
    const skillPath = join(def.skillRoot(ctx), SKILL_NAME);
    const skill = skillState(skillPath);
    const missing = reg.state === "ours" ? missingCommand(def, reg.entry, ctx) : undefined;
    const copyIssue = opts.checkCopies && reg.state === "ours" ? changedCopy(def, reg.entry, checked, ctx, missing) : undefined;
    const disabled = reg.state === "ours" ? reg.disabled : undefined;
    const shadow = def.id === "gemini-cli" && skill.state === "ours" ? geminiSkillShadow(ctx, skillPath) : undefined;
    return {
      id: def.id,
      label: def.label,
      detected: Boolean(path || bin),
      detectedBy: path ?? bin,
      configPath: def.configPath(ctx),
      registration: reg.state,
      registrationError: reg.state === "unreadable" || reg.state === "uneditable" ? reg.error : undefined,
      skillPath,
      skill: skill.state,
      skillCurrent: skill.state === "ours" ? skill.current : undefined,
      skillEdited: skill.state === "ours" ? skill.edited : undefined,
      commandMissing: reg.state === "ours" ? missing : undefined,
      copyChanged: copyIssue?.dir,
      copyProblem: copyIssue?.kind,
      copyProblemReason: copyIssue?.reason,
      disabled: disabled ? true : undefined,
      disabledReason: disabled?.reason,
      disabledHint: disabled?.doctorHint,
      skillShadowedBy: shadow?.path,
      skillShadowState: shadow?.state,
      commandOffSystemPath: reg.state === "ours" ? offSystemPath(def, reg.entry) : undefined,
      throughNpx: reg.state === "ours" && runsNpx(def, reg.entry) ? true : undefined,
      refreshableMcp: reg.state === "ours" && !disabled && isRecognizedRefreshEntry(def, reg.entry, ctx) ? true : undefined,
    };
  });
}

function CLIENTS_LIST(): ClientDef[] {
  return CLIENT_IDS.map((id) => CLIENTS[id]);
}

export interface SetupAction {
  /** "server": the copy of this package or managed CLI launcher that agents and skills use. */
  client: ClientId | "agents" | "server";
  kind:
    | "register-mcp"
    | "install-skill"
    | "remove-mcp"
    | "remove-skill"
    | "restore-skill"
    | "remove-leftovers"
    | "install-copy"
    | "remove-copy"
    | "restore-copy"
    | "install-launcher"
    | "remove-launcher"
    | "restore-launcher";
  method: "client-cli" | "edit-json" | "edit-toml" | "copy-dir" | "remove-dir" | "move-dir" | "remove-file" | "write-file" | "move-file";
  path: string;
  summary: string;
  commands?: string[][];
  /** The person's file as it was before setup first changed it. */
  backup?: string;
  /**
   * --force over the person's own entry when the record above does not hold it: where setup copies the
   * file before it replaces the entry, so the entry and its secrets are not lost.
   */
  replaced?: string;
  /** The record that setup created the file, and the folders it made for it. */
  created?: string;
  blocked?: string;
  upToDate?: boolean;
  /** --force: replace an entry, CLI launcher, or skill folder setup did not create. */
  force?: boolean;
  /** True when a register-mcp action only refreshes an existing active setup entry (default mode without --mcp). */
  refreshOnly?: boolean;
  /** True when a register-mcp action only records an already-matching config path into the copy marker (never edits the config file). */
  recordOnly?: boolean;
  /** True when an install-skill action only refreshes launcher target fields in an unmodified skill's `.verifyanything.json` marker. */
  markerOnly?: boolean;
  /** Settings the person added to setup's entry, which an update keeps. */
  keeps?: string[];
}

function backupPath(path: string): string {
  return `${path}.va.backup`;
}

function createdPath(path: string): string {
  return `${path}.va.created`;
}

function replacedPath(path: string): string {
  return `${path}.va.replaced`;
}

/**
 * Whether replacing the entry in `path` needs a copy of the file first: setup already keeps a record of
 * it, from before its first change, so it takes no new backup, and that record does not hold what the
 * file holds now. Without a record, the first backup takes the file as it is, entry and all.
 */
function needsReplacedCopy(path: string): boolean {
  if (!existsSync(path)) return false;
  const backup = backupPath(path);
  if (existsSync(backup)) return !readFileSync(path).equals(readFileSync(backup));
  return existsSync(createdPath(path));
}

/**
 * Writes `data` to a fresh temp file at `tmp` without ever following a pre-existing symlink:
 * unlinks any prior entry at `tmp`, then opens with O_CREAT | O_EXCL.
 */
function writeExclusiveTemp(tmp: string, data: string | Buffer, mode?: number): void {
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode ?? 0o666);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  if (mode !== undefined) chmodSync(tmp, mode);
}

/** Copies `src`'s bytes and permissions into a fresh temp file at `tmp` without following a symlink at `tmp`. */
function copyToExclusiveTemp(src: string, tmp: string): void {
  const mode = statSync(src).mode & 0o7777;
  writeExclusiveTemp(tmp, readFileSync(src), mode);
}

/** Copies the file to its .va.replaced path, through a temp file, with the file's permissions. */
function keepReplacedCopy(path: string): string {
  const replaced = replacedPath(path);
  if (present(replaced)) throw new Error(`${replaced} holds a copy from an earlier run, so setup cannot keep another copy of your entry there. Nothing was changed. Move it, then rerun.`);
  copyToExclusiveTemp(path, `${replaced}.tmp`);
  renameSync(`${replaced}.tmp`, replaced);
  return replaced;
}

function inside(home: string, path: string): boolean {
  const rel = relative(home, path);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel);
}

/**
 * Resolves `p` following symlinks left-to-right (even through nonexistent/dangling tails), using
 * `realpathSync.native` when the target exists so nested symlinks match OS path lookup.
 */
function resolvePathFollowingSymlinks(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync.native(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new Error(`${p} is a chain of more than 40 symbolic links.`);
    // Propagate ENOTDIR and all non-ENOENT errors immediately so traversing through a regular file is never masked (S10).
    if (code !== "ENOENT") throw e;
  }
  const segSep = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const parsed = parse(abs);
  let cur = parsed.root;
  const queue = abs
    .slice(parsed.root.length)
    .split(segSep)
    .filter(Boolean);
  let hops = 0;
  let missingAncestor: string | undefined;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      if (missingAncestor) {
        // Collapsing `..` after a nonexistent directory produces a target the OS will not actually
        // resolve through this link (S10, S15).
        throw new Error(`${p} traverses ".." through a missing directory (${missingAncestor}).`);
      }
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, seg);
    if (missingAncestor) {
      cur = next;
      continue;
    }
    let st;
    try {
      st = lstatSync(next);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        // Canonicalize the deepest existing ancestor so Windows 8.3 short paths (e.g. RUNNER~1)
        // match standInRealHome / realpathSync.native.
        try {
          cur = realpathSync.native(cur);
        } catch {
          // Keep cur if the ancestor cannot be canonicalized.
        }
        const canonicalNext = join(cur, seg);
        missingAncestor = canonicalNext;
        cur = canonicalNext;
        continue;
      }
      throw e;
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) throw new Error(`${p} is a chain of more than 40 symbolic links.`);
      const rawTarget = readlinkSync(next);
      const target = process.platform === "win32" ? stripWindowsPrefix(rawTarget) : rawTarget;
      if (process.platform === "win32" ? win32.isAbsolute(target) : isAbsolute(target)) {
        const tp = parse(target);
        // On Windows, a drive-relative symlink target like `\foo` inherits `cur`'s drive root.
        cur = process.platform === "win32" && /^[\\/]$/.test(tp.root) ? parse(cur).root : tp.root;
        queue.unshift(
          ...target
            .slice(tp.root.length)
            .split(segSep)
            .filter(Boolean),
        );
      } else {
        queue.unshift(...target.split(segSep).filter(Boolean));
      }
    } else {
      if (queue.length > 0 && !st.isDirectory()) {
        throw new Error(`${p} traverses a non-directory path component at ${next}.`);
      }
      cur = next;
    }
  }
  return cur;
}

/**
 * Checks that `path` resolves unambiguously (no non-directory intermediate component, no `..`
 * through a missing directory, no symlink loop) and that an inaccessible `path` does not point at
 * an already-existing target file (S10, S15).
 */
function configLinkProblem(path: string): string | undefined {
  let target: string;
  try {
    target = linkTarget(path);
  } catch (e) {
    return `${path} cannot be resolved (${(e as Error).message}). Fix or remove the link, then rerun setup.`;
  }
  if (!existsSync(path) && present(target)) {
    return `${path} is not accessible, but its resolved target ${target} already exists. Fix or remove the link, then rerun setup.`;
  }
  return undefined;
}

/** Real path of `ctx.home` for stand-in home containment checks, or undefined on the real home. */
function standInRealHome(ctx: SetupContext): string | undefined {
  return ctx.realHome ? undefined : realpathAncestors(ctx.home);
}

/**
 * On a stand-in home (`--home` / `VA_HOME`), verifies that `targetPath` (and its parent directory)
 * resolve inside the real stand-in home so symlinks cannot escape outside it.
 */
function standInEscape(ctx: SetupContext, targetPath: string, opts: { followLeaf?: boolean } = {}): string | undefined {
  const realHome = standInRealHome(ctx);
  if (!realHome) return undefined;
  let parentResolved: string;
  try {
    parentResolved = resolvePathFollowingSymlinks(dirname(targetPath));
  } catch (e) {
    return `${targetPath} cannot be used inside stand-in home ${ctx.home} (${(e as Error).message}).`;
  }
  if (!sameOrWithin(realHome, parentResolved)) {
    return `${targetPath}'s folder resolves to ${parentResolved}, which is outside stand-in home ${ctx.home}. Setup refuses to change anything outside a stand-in home.`;
  }
  if (opts.followLeaf !== false) {
    let resolved: string;
    try {
      resolved = resolvePathFollowingSymlinks(targetPath);
    } catch (e) {
      return `${targetPath} cannot be used inside stand-in home ${ctx.home} (${(e as Error).message}).`;
    }
    if (!sameOrWithin(realHome, resolved)) {
      return `${targetPath} resolves to ${resolved}, which is outside stand-in home ${ctx.home}. Setup refuses to change anything outside a stand-in home.`;
    }
  }
  return undefined;
}

/**
 * Whether setup may record, and uninstall may remove once empty, a folder setup made: one in the home,
 * or one on the way to an agent's config or skills folder that CODEX_HOME, CLAUDE_CONFIG_DIR, or
 * GEMINI_CLI_HOME puts outside the home. The home and the folders above it never count.
 */
function ownable(ctx: SetupContext, dir: string): boolean {
  const realHome = standInRealHome(ctx);
  if (realHome) {
    try {
      const resolved = resolvePathFollowingSymlinks(dir);
      return resolved !== realHome && sameOrWithin(realHome, resolved);
    } catch {
      return false;
    }
  }
  if (inside(ctx.home, dir)) return true;
  const d = resolve(dir);
  if (d === dirname(d) || d === resolve(ctx.home) || inside(d, ctx.home)) return false;
  return CLIENTS_LIST().some((def) => [dirname(def.configPath(ctx)), def.skillRoot(ctx)].some((p) => resolve(p) === d || inside(d, resolve(p))));
}

/** The folders from `dir` upward that do not exist yet and setup may own, outermost first. */
function missingDirs(dir: string, ctx: SetupContext): string[] {
  const out: string[] = [];
  for (let d = dir; !existsSync(d) && ownable(ctx, d); d = dirname(d)) out.unshift(d);
  return out;
}

/** The folders a setup record says setup created, limited to those setup may own. */
function recordedDirs(record: string, ctx: SetupContext): string[] {
  try {
    const dirs = (JSON.parse(readFileSync(record, "utf8")) as { folders?: unknown }).folders;
    return Array.isArray(dirs) ? dirs.filter((d): d is string => typeof d === "string" && ownable(ctx, d)) : [];
  } catch {
    return [];
  }
}

/**
 * The list of folders a setup or uninstall run is about to make, or about to empty, in a file in the home.
 * It is written before the folders are made and before the records that list them are deleted, and
 * deleted once the run ends, so a run killed partway leaves it, and the next run finishes the job: setup
 * records those folders, and uninstall removes them once they are empty.
 */
const JOURNAL = ".verifyanything-folders.json";

function journalPath(ctx: SetupContext): string {
  return join(ctx.home, JOURNAL);
}

/** The folders the journal lists, limited to those setup may own. */
function journalFolders(ctx: SetupContext): string[] {
  return recordedDirs(journalPath(ctx), ctx);
}

/** Adds `dirs` to the journal, written whole through a temp file. */
function journal(ctx: SetupContext, dirs: string[]): void {
  const known = journalFolders(ctx);
  const add = [...new Set(dirs)].filter((d) => ownable(ctx, d) && !known.includes(d));
  if (!add.length) return;
  const file = journalPath(ctx);
  const note = `A va setup or uninstall run was working on these folders. The next run records them, or removes them if they are empty, and deletes this file.`;
  writeExclusiveTemp(`${file}.tmp`, JSON.stringify({ note, folders: [...known, ...add] }, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

/**
 * The folders setup makes on the way to `dir`, outermost first, written to the journal before any is
 * made: those missing now, and those a killed run made and the journal lists, which hold `dir`.
 */
function foldersToMake(ctx: SetupContext, dir: string): string[] {
  const missing = missingDirs(dir, ctx);
  journal(ctx, missing);
  const held = journalFolders(ctx).filter((d) => dir === d || dir.startsWith(d + sep));
  return [...new Set([...held, ...missing])].sort((a, b) => a.length - b.length);
}

/** The leftover a killed run's journal is, as an action, so a later setup or uninstall has something to do. */
function journalLeftover(ctx: SetupContext): SetupAction[] {
  const folders = journalFolders(ctx);
  if (!existsSync(journalPath(ctx))) return [];
  return [
    {
      client: "server",
      kind: "remove-leftovers",
      method: "remove-file",
      path: journalPath(ctx),
      summary: folders.length ? `Finish a killed run: remove the folders it made if they are empty (${folders.join(", ")}), and delete ${journalPath(ctx)}` : `Delete ${journalPath(ctx)}, which a killed run left`,
    },
  ];
}

/**
 * The temp files setup writes beside an agent's config and renames into place: the new config, and the
 * backup and created records. A run stopped before the rename leaves them. The new config holds the
 * whole file, and any of them keeps a folder setup made from being empty, so uninstall deletes them.
 */
function strayTemps(path: string): string[] {
  let target = path;
  try {
    target = linkTarget(path);
  } catch {
    // A chain of links too long to follow: look beside the path itself.
  }
  return [`${target}.va.tmp`, `${backupPath(path)}.tmp`, `${createdPath(path)}.tmp`].filter((p) => existsSync(p));
}

/** Whether setup registers this client through its own CLI: Claude Code on a real home with `claude` installed. */
function usesCli(def: ClientDef, ctx: SetupContext): boolean {
  return def.id === "claude-code" && ctx.realHome && def.bin !== undefined && which(def.bin) !== undefined;
}

/**
 * The settings in setup's entry that setup did not write: keys the person added, or changed from the
 * value setup writes. An update changes only the command and args, so it keeps all of them.
 */
function keptSettings(def: ClientDef, reg: Registration, ctx: SetupContext): string[] {
  if (reg.state !== "ours") return [];
  if (def.format === "json") {
    const entry = (reg.entry ?? {}) as Record<string, unknown>;
    const template = def.entry(ctx.launcher) as Record<string, unknown>;
    // Parsed objects have no prototype, so compare plain copies.
    const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));
    return Object.keys(entry).filter((k) => k !== "command" && k !== "args" && !(k in template && isDeepStrictEqual(plain(entry[k]), plain(template[k]))));
  }
  const text = readFileSync(def.configPath(ctx), "utf8");
  const scan = scanToml(text);
  if (!scan.block) return [];
  const ours = new Set(tomlBlockText(ctx.launcher));
  const out: string[] = [];
  for (let i = scan.block.start + 1; i < scan.block.main; i++) {
    const key = scan.keys.get(i);
    if (!key || (key.length === 1 && (key[0] === "command" || key[0] === "args"))) continue;
    if (!ours.has(scan.lines[i]!.trim())) out.push(key.join("."));
  }
  for (const path of scan.subTables?.values() ?? []) out.push(path.join("."));
  return [...new Set(out)];
}

function sameEntry(a: unknown, b: unknown): boolean {
  const pick = (x: unknown): string => {
    const o = (x ?? {}) as { command?: unknown; args?: unknown };
    return JSON.stringify([o.command, o.args]);
  };
  return pick(a) === pick(b);
}

export interface PlanSetupOptions {
  clients: ClientId[];
  skill: boolean;
  /**
   * true: register MCP for every selected client.
   * false: leave MCP configs untouched.
   * undefined (default): CLI + skill mode — do not add new MCP entries, but refresh any selected client
   * that already has an active setup-owned MCP entry.
   */
  mcp?: boolean;
  /**
   * Whether to install or update setup's fixed CLI launcher (<copyBase>/bin/va).
   * Defaults to true when installing a skill or when setup's managed launcher is already installed.
   */
  cliLauncher?: boolean;
  force?: boolean;
}

/** Every known skill destination path setup may have installed in this home (including recorded custom dirs). */
function knownSkillPaths(ctx: SetupContext): string[] {
  const defaults = [
    join(ctx.home, ".claude", "skills", SKILL_NAME),
    join(ctx.home, ".codex", "skills", SKILL_NAME),
    join(ctx.home, ".cursor", "skills", SKILL_NAME),
    join(ctx.home, ".gemini", "skills", SKILL_NAME),
    sharedSkillPath(ctx),
  ];
  const current = CLIENT_IDS.map((id) => join(CLIENTS[id].skillRoot(ctx), SKILL_NAME));
  const recorded = launcherMetaSkills(launcherDir(ctx.home, ctx.realHome));
  return [...new Set([...current, ...defaults, ...recorded])];
}

/** Currently installed setup-owned skill directories in this home. */
function installedSkillPaths(ctx: SetupContext): string[] {
  return knownSkillPaths(ctx).filter((p) => !standInEscape(ctx, p, { followLeaf: false }) && skillState(p).state === "ours");
}

/**
 * First remaining consumer of setup's managed CLI launcher (excluding skills in `removing` and setup's
 * own MCP entry for clients in `changingMcp`), or undefined when no skill or MCP config still needs it.
 */
function launcherUser(ctx: SetupContext, removing: readonly string[] = [], changingMcp: readonly ClientId[] = []): string | undefined {
  const dropping = new Set<string>();
  for (const p of removing) {
    dropping.add(resolve(p));
    dropping.add(realpathOr(p));
  }
  for (const p of knownSkillPaths(ctx)) {
    if (dropping.has(resolve(p)) || dropping.has(realpathOr(p))) continue;
    if (standInEscape(ctx, p, { followLeaf: false })) continue;
    if (skillState(p).state === "ours") return p;
  }
  const lp = managedLauncherPath(ctx.home, ctx.realHome);
  for (const file of configFiles(ctx)) {
    if (standInEscape(ctx, file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        return `setup cannot read ${file} (${(e as NodeJS.ErrnoException).code}), so it may start it`;
      }
      continue;
    }
    const realFile = realpathAncestors(file);
    const def = CLIENT_IDS.map((id) => CLIENTS[id]).find((d) => changingMcp.includes(d.id) && realpathAncestors(d.configPath(ctx)) === realFile);
    if (def) {
      try {
        text = withoutEntry(def, text, false);
      } catch {
        // Setup cannot take its entry out of this text, so the whole file counts.
      }
    }
    if (pathMatchesDir(lp, text)) return file;
  }
  return undefined;
}

/** Resolves symlinks along `p`, walking up to the nearest existing ancestor when `p` itself does not exist. */
function realpathAncestors(p: string): string {
  const resolved = resolve(p);
  try {
    return realpathSync.native(resolved);
  } catch {
    // Walk up so symlinks in existing ancestors still resolve (e.g. moved-aside copies).
  }
  const tail: string[] = [];
  let cur = resolved;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return resolved;
    tail.unshift(basename(cur));
    cur = parent;
    try {
      return join(realpathSync.native(cur), ...tail);
    } catch {
      // Keep walking up.
    }
  }
}

function stripWindowsPrefix(p: string): string {
  return p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^(?:\\\\\?\\|\\\?\?\\)/, "");
}

function isAbsolutePathText(s: string): boolean {
  const cleaned = stripWindowsPrefix(s);
  return cleaned.startsWith("/") || /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(cleaned);
}

function sameOrWithin(dir: string, candidate: string): boolean {
  const cleanDir = stripWindowsPrefix(dir);
  const cleanCandidate = stripWindowsPrefix(candidate);
  const windows = /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(cleanDir);
  const norm = (p: string): string => {
    const unified = windows ? p.replace(/\\/g, "/").toLowerCase() : p;
    return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
  };
  const d = norm(cleanDir);
  const c = norm(cleanCandidate);
  return c === d || c.startsWith(d === "/" ? "/" : `${d}/`);
}

function extractAbsolutePaths(text: string): string[] {
  const found = new Set<string>();
  const add = (s: string): void => {
    if (!s) return;
    if (isAbsolutePathText(s)) found.add(s);
    const pct = s.replace(/%%/g, "%");
    if (pct !== s && isAbsolutePathText(pct)) found.add(pct);
    for (const part of s.split(/\s+/)) {
      const cleaned = part.replace(/^["'`(=]+|["'`,;)]+$/g, "");
      if (isAbsolutePathText(cleaned)) found.add(cleaned);
    }
  };
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    try {
      const parsed = JSON.parse(m[0]) as unknown;
      if (typeof parsed === "string") add(parsed);
    } catch {
      add((m[1] ?? "").replace(/\\\\/g, "\\"));
    }
  }
  for (const m of text.matchAll(/'((?:[^']|'\\'')*)'/g)) {
    add((m[1] ?? "").replace(/'\\''/g, "'"));
  }
  for (const tok of text.split(/\s+/)) {
    const cleaned = tok.replace(/^["'`(=]+|["'`,;)]+$/g, "");
    if (isAbsolutePathText(cleaned)) found.add(cleaned);
  }
  return [...found];
}

/** Whether `textOrPath` references `dir`, resolving symlinks on both `dir` and paths extracted from config/launcher text. */
function pathMatchesDir(dir: string, textOrPath: string, isPath = false): boolean {
  const realDir = realpathAncestors(dir);
  if (namedIn(dir, textOrPath) || (realDir !== dir && namedIn(realDir, textOrPath))) return true;
  if (isPath) {
    const realTarget = realpathAncestors(textOrPath);
    return sameOrWithin(dir, textOrPath) || sameOrWithin(realDir, textOrPath) || sameOrWithin(dir, realTarget) || sameOrWithin(realDir, realTarget);
  }
  for (const candidate of extractAbsolutePaths(textOrPath)) {
    const realCand = realpathAncestors(candidate);
    if (sameOrWithin(realDir, realCand) || sameOrWithin(dir, realCand)) return true;
  }
  return false;
}

/** Reads any copy references from a launcher or launcher-backup file (resolving symlinks and reading regular symlink targets). */
function launcherFileRefs(file: string): { unknown: boolean; refs: string[]; error?: string } {
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { unknown: false, refs: [] };
    return { unknown: true, refs: [], error: (e as Error).message };
  }
  const refs: string[] = [];
  if (st.isSymbolicLink()) {
    try {
      const link = readlinkSync(file);
      refs.push(link);
      const resolved = resolve(realpathOr(dirname(file)), link);
      refs.push(resolved, realpathAncestors(resolved));
    } catch (e) {
      return { unknown: true, refs: [], error: (e as Error).message };
    }
    let targetStat;
    try {
      targetStat = statSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { unknown: false, refs: [...new Set(refs)] };
      return { unknown: true, refs: [...new Set(refs)], error: (e as Error).message };
    }
    if (!targetStat.isFile()) return { unknown: false, refs: [...new Set(refs)] };
  } else if (!st.isFile()) {
    return { unknown: false, refs: [] };
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return { unknown: true, refs: [...new Set(refs)], error: (e as Error).message };
  }
  refs.push(text);
  const parsed = parseManagedLauncher(text);
  if (parsed) refs.push(parsed.script, realpathAncestors(parsed.script));
  return { unknown: false, refs: [...new Set(refs)] };
}

/** Verifies that setup's managed CLI launcher is on disk, ours, executable, user-owned, and points at intact live targets. */
function managedLauncherLive(ctx: SetupContext): { ok: true; path: string; node: string; script: string } | { ok: false; reason: string } {
  const path = managedLauncherPath(ctx.home, ctx.realHome);
  const st = inspectManagedLauncher(path);
  if (st.state === "none") return { ok: false, reason: `${path} does not exist` };
  if (st.state === "unreadable") return { ok: false, reason: `${st.path} could not be read (${st.error})` };
  if (st.state === "foreign") return { ok: false, reason: `${path} is not setup's managed launcher` };
  if (!st.executable) return { ok: false, reason: `${path} is not executable` };
  const open = othersCanChange(path);
  if (open) return { ok: false, reason: othersMessage(open) };
  if (!isExecutableFile(st.node)) return { ok: false, reason: `Node at ${st.node} is missing or not executable` };
  if (!isReadableFile(st.script)) return { ok: false, reason: `CLI script at ${st.script} is missing or unreadable` };
  const base = copyBase(ctx.home, ctx.realHome);
  const candidateCopy = dirname(dirname(st.script));
  const copyCheck = inspectManagedCopy(candidateCopy, base);
  if (copyCheck.managed && !copyCheck.ok) {
    return { ok: false, reason: copyCheck.reason };
  }
  return { ok: true, path, node: st.node, script: st.script };
}

/** The step that installs or updates the fixed unversioned `va` CLI launcher in `<copyBase>/bin/`. */
function launcherAction(ctx: SetupContext, opts: { force?: boolean }, copy?: SetupAction): SetupAction {
  const path = managedLauncherPath(ctx.home, ctx.realHome);
  const dir = dirname(path);
  const st = inspectManagedLauncher(path);
  const meta = inspectLauncherMeta(dir);
  const target = launcherTarget(ctx.launcher);
  const backup = backupPath(path);
  const action: SetupAction = {
    client: "server",
    kind: "install-launcher",
    method: "write-file",
    path,
    summary: "",
    force: opts.force,
  };
  let expected: string | undefined;
  let renderError: string | undefined;
  if (target) {
    try {
      expected = renderManagedLauncher(target.node, target.script);
    } catch (e) {
      renderError = (e as Error).message;
    }
  }
  const escapedLauncher = standInEscape(ctx, path);
  if (escapedLauncher) {
    action.blocked = escapedLauncher;
  } else if (ctx.launcher.problem) {
    action.blocked = ctx.launcher.problem;
  } else if (!target) {
    action.blocked = "Setup could not determine the Node and CLI script paths for the va launcher.";
  } else if (renderError) {
    action.blocked = renderError;
  } else if (copy?.blocked) {
    action.blocked = "The copy of Verify Anything the va CLI launcher would start cannot be installed. Fix what the Verify Anything line says, then rerun setup.";
  } else {
    const open = othersCanChange(path);
    if (open) action.blocked = othersMessage(open);
    else if (meta.state === "foreign") action.blocked = `${meta.path} exists and setup did not create it. Move it, then rerun setup.`;
    else if (meta.state === "unreadable") action.blocked = `${meta.path} could not be read (${meta.error}). Fix or move the file, then rerun setup.`;
    else if (st.state === "unreadable") action.blocked = `${st.path} could not be read (${st.error}). Fix or move the file, then rerun setup.`;
    else if (st.state === "foreign" && !opts.force) action.blocked = `${path} exists and setup did not create it. Move it, or rerun with --force to replace it (your file moves to ${backup}).`;
    else if (st.state === "foreign" && opts.force && present(backup)) action.blocked = `${backup} holds a copy from an earlier run, so setup cannot keep one there. Move it, then rerun.`;
  }
  if (st.state === "foreign") action.backup = backup;
  const recordedSkills = new Set(launcherMetaSkills(dir).flatMap((s) => [resolve(s), realpathOr(s)]));
  const missingSkillRecord = installedSkillPaths(ctx).some((s) => !recordedSkills.has(resolve(s)) && !recordedSkills.has(realpathOr(s)));
  const targetsLive = st.state === "ours" && isExecutableFile(st.node) && isReadableFile(st.script);
  // S2: finalize interrupted launcher metadata that still carries previousHash so old paths stop matching.
  const hasPendingPreviousHash = meta.state === "ours" && meta.previousHash !== undefined;
  if (!action.blocked && st.state === "ours" && expected !== undefined && st.text === expected && st.executable && targetsLive && !missingSkillRecord && !hasPendingPreviousHash) {
    action.upToDate = true;
    action.summary = `The va CLI launcher at ${path} is already current.`;
  } else {
    action.summary =
      st.state === "none"
        ? `Install the va CLI launcher at ${path}`
        : st.state === "foreign"
          ? `Replace ${path}, which setup did not create, with the va CLI launcher. Your file moves to ${backup}, and uninstall puts it back`
          : `Update the va CLI launcher at ${path}`;
  }
  return action;
}

export function planSetup(ctx: SetupContext, opts: PlanSetupOptions): SetupAction[] {
  const actions: SetupAction[] = [];
  const mcpClients: ClientId[] = [];
  for (const id of opts.clients) {
    if (opts.mcp === false) continue;
    const def = CLIENTS[id];
    const reg = readRegistration(def, ctx);
    // Explicit --mcp registers every selected agent; default mode only refreshes recognized active setup MCP entries.
    if (opts.mcp === true || (reg.state === "ours" && !reg.disabled && isRecognizedRefreshEntry(def, reg.entry, ctx))) {
      mcpClients.push(id);
    }
  }
  const launcherPath = managedLauncherPath(ctx.home, ctx.realHome);
  const existingLauncher = inspectManagedLauncher(launcherPath);
  // Installing a skill always requires a working managed CLI launcher; MCP-only runs (`--no-skill`)
  // leave any existing shared CLI launcher and its managed copy untouched unless explicitly asked.
  const wantLauncher = opts.skill ? true : Boolean(opts.cliLauncher);

  // Plan skill actions up front so we know whether every skill is blocked before committing to a copy or launcher.
  const skillActions: SetupAction[] = [];
  const staleSkillRemovals: SetupAction[] = [];
  if (opts.skill) {
    const desiredTarget = launcherTarget(ctx.launcher);
    const targets: { client: ClientId | "agents"; root: string; note?: string }[] = opts.clients.length
      ? opts.clients.map((id) => ({ client: id, root: CLIENTS[id].skillRoot(ctx) }))
      : [{ client: "agents", root: dirname(sharedSkillPath(ctx)) }];
    // Gemini CLI loads `<geminiHome>/.agents/skills/verify-anything` ahead of `.gemini/skills/verify-anything`.
    // When that shared copy is setup's own and stale/outdated, update it alongside Gemini so upgrades take effect.
    if (opts.clients.includes("gemini-cli")) {
      const geminiSkillDest = join(CLIENTS["gemini-cli"].skillRoot(ctx), SKILL_NAME);
      const shared = join(geminiHome(ctx), ".agents", "skills", SKILL_NAME);
      if (
        realpathAncestors(shared) !== realpathAncestors(geminiSkillDest) &&
        !standInEscape(ctx, shared, { followLeaf: false }) &&
        !targets.some((t) => realpathAncestors(join(t.root, SKILL_NAME)) === realpathAncestors(shared))
      ) {
        const sharedSt = skillState(shared);
        const sharedMarker = readMarker(shared);
        const sharedMarkerOk =
          !wantLauncher ||
          (sharedMarker.launcher === launcherPath &&
            (!desiredTarget || (sharedMarker.node === desiredTarget.node && sharedMarker.script === desiredTarget.script)));
        if (sharedSt.state === "ours" && (!sharedSt.current || !sharedMarkerOk)) {
          targets.push({ client: "agents", root: dirname(shared) });
        } else if (sharedSt.state === "foreign" && hasValidGeminiSkillFrontmatter(join(shared, "SKILL.md"))) {
          const geminiTarget = targets.find((t) => t.client === "gemini-cli");
          if (geminiTarget) geminiTarget.note = ` (note: ${shared} takes precedence for Gemini CLI)`;
        }
      }
    }
    for (const t of targets) {
      const dest = join(t.root, SKILL_NAME);
      const st = skillState(dest);
      const backup = skillBackupPath(dest);
      const note = t.note ?? "";
      const action: SetupAction = {
        client: t.client,
        kind: "install-skill",
        method: "copy-dir",
        path: dest,
        summary:
          (st.state === "none"
            ? `Install the ${SKILL_NAME} skill to ${dest}`
            : st.state === "foreign"
              ? `Replace the folder at ${dest}, which setup did not install, with the ${SKILL_NAME} skill. Your folder moves to ${backup}, and uninstall puts it back`
              : st.edited
                ? `Replace the ${SKILL_NAME} skill at ${dest}, which has changes made after setup installed it. Your copy moves to ${backup}`
                : `Update the ${SKILL_NAME} skill at ${dest}`) + note,
        force: opts.force,
      };
      const escapedSkill = standInEscape(ctx, dest, { followLeaf: false }) ?? standInEscape(ctx, backup, { followLeaf: false });
      if (holdsWork(st)) action.backup = backup;
      if (escapedSkill) action.blocked = escapedSkill;
      else if (st.state === "foreign" && !opts.force) action.blocked = `${dest} exists and was not installed by setup. Move it, or rerun with --force to move it to ${backup}.`;
      else if (holdsWork(st) && !opts.force) action.blocked = `${dest} has changes made after setup installed it. Move what you want to keep, or rerun with --force to move your copy to ${backup}.`;
      else if (holdsWork(st) && present(backup)) action.blocked = `${backup} holds a copy from an earlier run, so setup cannot keep one there. Move it, then rerun.`;
      const existingMarker = readMarker(dest);
      const launcherMatches =
        !wantLauncher ||
        (existingMarker.launcher === launcherPath &&
          (!desiredTarget || (existingMarker.node === desiredTarget.node && existingMarker.script === desiredTarget.script)));
      if (!action.blocked && st.state === "ours" && st.current && launcherMatches) {
        action.upToDate = true;
        action.summary = `The ${SKILL_NAME} skill at ${dest} is already current.${note}`;
      } else if (!action.blocked && st.state === "ours" && st.current && !launcherMatches) {
        action.summary = `Update the ${SKILL_NAME} skill at ${dest} to record the va CLI launcher at ${launcherPath}${note}`;
      }
      skillActions.push(action);
      // An install clears the copies killed runs left. When there is no install to run, clear them here,
      // since one inside the skills folder is a second copy of the skill to an agent.
      if (!escapedSkill && (action.upToDate || action.blocked)) {
        for (const path of staleWorkDirs(dest, standInRealHome(ctx))) {
          if (!standInEscape(ctx, path, { followLeaf: false })) {
            staleSkillRemovals.push({ client: t.client, kind: "remove-skill", method: "remove-dir", path, summary: `Remove the unfinished copy of the ${SKILL_NAME} skill a killed run left at ${path}` });
          }
        }
      }
    }
  }

  // Skip installing a brand-new launcher if every requested skill is blocked and no setup skill exists on disk.
  const allSkillsBlocked = skillActions.length > 0 && skillActions.every((a) => a.blocked);
  const includeLauncher = wantLauncher && !(opts.cliLauncher === undefined && existingLauncher.state === "none" && allSkillsBlocked && installedSkillPaths(ctx).length === 0);

  // The copy the launcher and MCP entries start goes in first, so nothing ever names a copy that is not there.
  const copy = mcpClients.length || includeLauncher ? copyAction(ctx) : undefined;
  if (copy) actions.push(copy);

  const launcherStep = includeLauncher ? launcherAction(ctx, opts, copy) : undefined;
  if (launcherStep) {
    actions.push(launcherStep);
    if (launcherStep.upToDate || launcherStep.blocked) {
      const binDir = dirname(launcherPath);
      if (!standInEscape(ctx, launcherPath, { followLeaf: false })) {
        for (const stale of [...staleLauncherWork(binDir), ...staleLauncherLocks(binDir)]) {
          if (!standInEscape(ctx, stale, { followLeaf: false })) {
            actions.push({ client: "server", kind: "remove-leftovers", method: "remove-file", path: stale, summary: `Delete ${stale}, a temp file a setup run left when it was stopped` });
          }
        }
      }
    }
    // Plan explicit marker updates for other unmodified managed skills whose recorded launcher target will change (S34).
    const desiredLauncherTarget = launcherTarget(ctx.launcher);
    if (!launcherStep.blocked && desiredLauncherTarget) {
      const plannedSkillSet = new Set<string>();
      for (const a of skillActions) {
        plannedSkillSet.add(resolve(a.path));
        plannedSkillSet.add(realpathAncestors(a.path));
      }
      for (const dir of installedSkillPaths(ctx)) {
        if (plannedSkillSet.has(resolve(dir)) || plannedSkillSet.has(realpathAncestors(dir))) continue;
        const markerFile = join(dir, MARKER);
        if (standInEscape(ctx, dir, { followLeaf: false }) || standInEscape(ctx, markerFile, { followLeaf: false })) continue;
        if (holdsWork(skillState(dir))) continue;
        try {
          if (!lstatSync(markerFile).isFile()) continue;
        } catch {
          continue;
        }
        const existing = readMarker(dir);
        if (existing.launcher === launcherPath && existing.node === desiredLauncherTarget.node && existing.script === desiredLauncherTarget.script) continue;
        const matchedClient = CLIENT_IDS.find((id) => realpathAncestors(join(CLIENTS[id].skillRoot(ctx), SKILL_NAME)) === realpathAncestors(dir));
        skillActions.push({
          client: matchedClient ?? "agents",
          kind: "install-skill",
          method: "write-file",
          path: markerFile,
          markerOnly: true,
          summary: `Update the va CLI launcher target in ${markerFile}`,
        });
      }
    }
  }

  for (const id of mcpClients) {
    const def = CLIENTS[id];
    const path = def.configPath(ctx);
    const reg = readRegistration(def, ctx);
    const desired = def.entry(ctx.launcher);
    const cliAvailable = usesCli(def, ctx);
    // An update edits setup's entry in place, so it can keep the person's settings. `claude mcp add`
    // cannot replace an entry; remove and add would drop them.
    const useCli = cliAvailable && reg.state !== "ours";
    const launchText = [ctx.launcher.command, ...ctx.launcher.args].join(" ");
    const action: SetupAction = {
      client: id,
      kind: "register-mcp",
      method: useCli ? "client-cli" : def.format === "json" ? "edit-json" : "edit-toml",
      path,
      summary: "",
      force: opts.force,
      refreshOnly: opts.mcp === undefined ? true : undefined,
    };
    const escapedConfig = standInEscape(ctx, path);
    const linkProblem = escapedConfig ?? configLinkProblem(path);
    if (linkProblem) {
      action.blocked = linkProblem;
    } else if (reg.state === "unreadable") {
      action.blocked = `${path} could not be read (${reg.error}). Fix or move the file, then rerun setup.`;
    } else if (reg.state === "uneditable") {
      action.blocked =
        def.format === "toml"
          ? `${path} ${reg.error} Setup only edits a [mcp_servers.${SERVER_NAME}] table. Add the server by hand, or change that part of the file, then rerun setup.`
          : `${path} ${reg.error} Fix that part of the file, then rerun setup.`;
    } else if (reg.state === "foreign" && !opts.force) {
      action.blocked = `${path} already has an MCP server named "${SERVER_NAME}" that setup did not create. Rename or remove it, or rerun with --force to replace it.`;
    } else if (ctx.launcher.problem) {
      action.blocked = ctx.launcher.problem;
    } else if (copy?.blocked) {
      action.blocked = `The copy of Verify Anything this entry would start cannot be installed. Fix what the Verify Anything line says, then rerun setup.`;
    } else if ("disabled" in reg && reg.disabled) {
      action.blocked = reg.disabled.setupMessage;
    }
    const verb = reg.state === "none" ? "Add" : "Update";
    const matchesDesired = reg.state === "ours" && sameEntry(def.format === "json" ? reg.entry : parseTomlEntry(String(reg.entry)), desired);
    const needsCopyRecord =
      matchesDesired &&
      ctx.launcher.kind === "copy" &&
      ctx.launcher.copy !== undefined &&
      !copyConfigs(ctx.launcher.copy.dir).some((recorded) => recorded === path || realpathAncestors(recorded) === realpathAncestors(path));
    if (!action.blocked && matchesDesired && !needsCopyRecord) {
      action.upToDate = true;
      action.summary = `${def.label} already runs the "${SERVER_NAME}" MCP server with this launcher.`;
    } else if (!action.blocked && matchesDesired && needsCopyRecord) {
      action.recordOnly = true;
      action.summary = `Record ${path} in the copy's marker so uninstall preserves the copy ${def.label} uses`;
    } else if (action.blocked && matchesDesired) {
      action.summary = `Configure the "${SERVER_NAME}" MCP server for ${def.label}`;
    } else {
      action.summary = `${verb} the "${SERVER_NAME}" MCP server for ${def.label}: ${launchText}`;
      const keeps = keptSettings(def, reg, ctx);
      if (keeps.length) {
        action.keeps = keeps;
        action.summary += `. Keeps the settings you added: ${keeps.join(", ")}`;
      }
    }
    if (!action.recordOnly) {
      if (useCli) action.commands = cliCommands(def, reg.state, ctx.launcher);
      if (reg.state === "foreign" && opts.force && needsReplacedCopy(path)) {
        action.replaced = replacedPath(path);
        if (present(action.replaced)) action.blocked ??= `${action.replaced} holds a copy from an earlier run, so setup cannot keep another copy of your entry there. Move it, then rerun.`;
      }
      if (existsSync(path) && (existsSync(backupPath(path)) || (reg.state !== "ours" && !existsSync(createdPath(path))))) {
        // A first backup is kept, or taken now. A file that already holds setup's entry is not the
        // person's original, and a file setup created has its record already, so neither gets one.
        action.backup = backupPath(path);
      } else if (!existsSync(path) && !cliAvailable) {
        // The claude CLI creates and owns ~/.claude.json, so on that path setup never deletes it.
        action.created = createdPath(path);
      }
    }
    actions.push(action);
  }

  // Never install a fresh skill without a working launcher when setup was asked to provide one.
  if (launcherStep?.blocked && !managedLauncherLive(ctx).ok) {
    for (const a of skillActions) {
      if (!a.blocked && !a.upToDate) {
        a.blocked = "The va CLI launcher cannot be installed. Fix what the Verify Anything line says, then rerun setup.";
      }
    }
  }
  actions.push(...skillActions, ...staleSkillRemovals);

  const copyConsumers = actions.filter((a) => a.kind === "register-mcp" || a.kind === "install-launcher");
  // No entry or launcher will start a new copy when every consumer is blocked, so none is installed.
  if (copy && !copy.blocked && (!copyConsumers.length || copyConsumers.every((a) => a.blocked))) {
    actions.splice(actions.indexOf(copy), 1);
  }
  const changing = actions.filter((a) => a.kind === "register-mcp" && !a.blocked).map((a) => a.client as ClientId);
  const updatingSkills = actions
    .filter((a) => a.kind === "install-skill" && !a.blocked && !a.upToDate)
    .map((a) => (a.markerOnly ? dirname(a.path) : a.path));
  const launcherChanges = Boolean(launcherStep && !launcherStep.blocked);
  const launcherPreservesBackup = Boolean(launcherStep && !launcherStep.blocked && launcherStep.backup);
  const keepsTargetCopy = changing.length > 0 || launcherChanges;
  actions.push(...copyRemovals(ctx, changing, { launcher: keepsTargetCopy ? ctx.launcher : undefined, launcherChanges, launcherPreservesBackup, updatingSkills }), ...journalLeftover(ctx));
  return actions;
}

/**
 * The step that installs the copy the copy launcher starts, or nothing for the local launcher. A copy
 * already there that holds the same files is current. A folder there that setup did not make is the
 * person's, and blocks the run.
 */
function copyAction(ctx: SetupContext): SetupAction | undefined {
  const c = ctx.launcher.copy;
  if (ctx.launcher.kind !== "copy" || !c) return undefined;
  const plan = planCopy(c.root, c.base);
  const action: SetupAction = { client: "server", kind: "install-copy", method: "copy-dir", path: c.dir, summary: "" };
  if (plan.problem) {
    action.summary = `Install Verify Anything ${plan.version} at ${c.dir}`;
    action.blocked = `Setup cannot copy itself to ${c.dir}: ${plan.problem} Run npx verifyanything@latest setup from your home folder.`;
    return action;
  }
  const escapedCopy = standInEscape(ctx, c.dir);
  if (escapedCopy) {
    action.summary = `Install Verify Anything ${plan.version} at ${c.dir}`;
    action.blocked = escapedCopy;
    return action;
  }
  const cliScript = join(c.dir, "dist", "cli.js");
  const open = othersCanChange(c.dir) ?? (existsSync(cliScript) ? othersCanChange(cliScript) : undefined);
  if (open) {
    action.summary = `Install Verify Anything ${plan.version} at ${c.dir}`;
    action.blocked = othersMessage(open);
    return action;
  }
  const state = copyState(plan);
  if (state === "current") {
    action.upToDate = true;
    action.summary = `Version ${plan.version} is already installed at ${c.dir}.`;
  } else if (state === "foreign") {
    action.summary = `Install Verify Anything ${plan.version} at ${c.dir}`;
    action.blocked = `${c.dir} exists and setup did not make it. Move it, then rerun setup.`;
  } else {
    action.summary =
      state === "none"
        ? `Install version ${plan.version} at ${c.dir}. The agents start this copy, so no repo can change the code that runs`
        : `Replace the copy at ${c.dir}, which holds other files than this version ${plan.version}`;
  }
  return action;
}

/**
 * Every file in this home that the agents setup knows may read MCP servers from, Claude Code's two
 * included: where CLAUDE_CONFIG_DIR, CODEX_HOME, and GEMINI_CLI_HOME point now, the default places,
 * which still start a copy while a variable points elsewhere, and every config setup registered one
 * of its copies in, which may sit under another CLAUDE_CONFIG_DIR, CODEX_HOME, or GEMINI_CLI_HOME.
 */
function configFiles(ctx: SetupContext): string[] {
  const claude = [join(claudeDir(ctx), ".config.json"), join(envDir(ctx, "CLAUDE_CONFIG_DIR") ?? ctx.home, ".claude.json")];
  const defaults = [
    join(ctx.home, ".claude", ".config.json"),
    join(ctx.home, ".claude.json"),
    join(ctx.home, ".codex", "config.toml"),
    join(ctx.home, ".cursor", "mcp.json"),
    join(ctx.home, ".gemini", "settings.json"),
  ];
  const base = copyBase(ctx.home, ctx.realHome);
  const recorded = [...copiesIn(base), ...movedAside(base).map((m) => m.from)].flatMap(copyConfigs);
  return [...new Set([...claude, ...CLIENT_IDS.map((id) => CLIENTS[id].configPath(ctx)), ...defaults, ...recorded])];
}

/**
 * The copies setup made that no config or CLI launcher would start after this run, and the work folders
 * killed runs left: the ones setup may delete. A client this run changes counts without setup's entry;
 * every other file (including the managed CLI launcher unless this run replaces or removes it) counts
 * as it is, so a copy still in use or wired up by hand stays.
 */
function copyRemovals(
  ctx: SetupContext,
  changing: ClientId[],
  opts: { launcher?: Launcher; launcherChanges?: boolean; launcherRemoved?: boolean; launcherPreservesBackup?: boolean; updatingSkills?: readonly string[] } = {},
): SetupAction[] {
  const base = copyBase(ctx.home, ctx.realHome);
  const target = opts.launcher ? launcherTarget(opts.launcher) : undefined;
  // The copy a setup run registers or points the launcher at stays, whether it installs it or runs from it.
  const runs = (d: string): boolean =>
    Boolean(
      opts.launcher &&
        (pathMatchesDir(d, JSON.stringify([opts.launcher.command, ...opts.launcher.args])) || (target && pathMatchesDir(d, target.script, true))),
    );
  const copies = copiesIn(base).filter((d) => !runs(d) && !standInEscape(ctx, d, { followLeaf: false }));
  const actions: SetupAction[] = staleCopyWork(base)
    .filter((p) => !standInEscape(ctx, p, { followLeaf: false }))
    .map((path) => ({ client: "server", kind: "remove-copy", method: "remove-dir", path, summary: `Remove the unfinished copy a killed run left at ${path}` }));
  const aside = movedAside(base).filter(({ from, to }) => !standInEscape(ctx, from, { followLeaf: false }) && !standInEscape(ctx, to, { followLeaf: false }));
  if (!copies.length && !aside.length) return actions;
  // A config or launcher setup cannot read may start any copy, so then no copy goes.
  let unknown = false;
  const texts = configFiles(ctx).flatMap((file) => {
    if (standInEscape(ctx, file)) return [];
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") unknown = true;
      return [];
    }
    const realFile = realpathAncestors(file);
    const def = CLIENT_IDS.map((id) => CLIENTS[id]).find((d) => changing.includes(d.id) && realpathAncestors(d.configPath(ctx)) === realFile);
    if (def) {
      try {
        text = withoutEntry(def, text, false);
      } catch {
        // Setup cannot take its entry out of this text, so the whole file counts.
      }
    }
    return [text];
  });
  const lp = managedLauncherPath(ctx.home, ctx.realHome);
  // The managed CLI launcher starts a copy unless this run replaces or removes it — and if --force
  // is about to move a foreign launcher to its backup, keep its copy alive until restoration.
  if ((!opts.launcherChanges && !opts.launcherRemoved) || opts.launcherPreservesBackup) {
    const lr = launcherFileRefs(lp);
    if (lr.unknown) unknown = true;
    texts.push(...lr.refs);
  }
  // A displaced foreign launcher backup will be restored on uninstall, so keep any copy it starts.
  const backupRefs = launcherFileRefs(backupPath(lp));
  if (backupRefs.unknown) unknown = true;
  texts.push(...backupRefs.refs);
  // Any installed managed skill whose marker is not being updated or removed in this run may still reference a copy script.
  const updatingSkillSet = new Set<string>();
  for (const s of opts.updatingSkills ?? []) {
    updatingSkillSet.add(resolve(s));
    updatingSkillSet.add(realpathAncestors(s));
  }
  for (const skillDir of knownSkillPaths(ctx)) {
    if (updatingSkillSet.has(resolve(skillDir)) || updatingSkillSet.has(realpathAncestors(skillDir))) continue;
    if (standInEscape(ctx, skillDir, { followLeaf: false })) continue;
    const markerFile = join(skillDir, MARKER);
    if (standInEscape(ctx, markerFile, { followLeaf: false })) continue;
    try {
      const st = lstatSync(markerFile);
      if (!st.isFile()) continue;
      const parsed: unknown = JSON.parse(readFileSync(markerFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as { package?: unknown; script?: unknown };
        if (obj.package === "verifyanything" && typeof obj.script === "string") {
          texts.push(obj.script, realpathAncestors(obj.script));
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") unknown = true;
    }
  }
  // A copy a killed run moved aside goes back while a config or launcher names its place, and goes otherwise.
  for (const { from, to } of aside) {
    if (unknown || runs(to) || texts.some((t) => pathMatchesDir(to, t))) actions.unshift({ client: "server", kind: "restore-copy", method: "move-dir", path: to, summary: `Put back the copy at ${to}, which a killed run moved to ${from}` });
    else actions.push({ client: "server", kind: "remove-copy", method: "remove-dir", path: from, summary: `Remove the copy a killed run moved to ${from}: no agent's config or CLI launcher starts it once this run is done` });
  }
  for (const dir of copies) {
    if (unknown || texts.some((t) => pathMatchesDir(dir, t))) continue;
    actions.push({ client: "server", kind: "remove-copy", method: "remove-dir", path: dir, summary: `Remove the copy at ${dir}: no agent's config or CLI launcher starts it once this run is done` });
  }
  return actions;
}

/** The folder name a work folder stands in for: .0.1.0.va.old-<pid>-<hex> is for 0.1.0. */
const WORK_TARGET = (path: string): string => /^\.(.+)\.va\.(?:tmp|old)-\d+-[0-9a-f]{8}$/.exec(basename(path))?.[1] ?? "";

/** Why setup may not delete the copy at `dir` now: a config or CLI launcher (or backup) names a path inside it, or cannot be read. */
function copyUser(ctx: SetupContext, dir: string): string | undefined {
  for (const file of configFiles(ctx)) {
    if (standInEscape(ctx, file)) continue;
    try {
      if (pathMatchesDir(dir, readFileSync(file, "utf8"))) return `${file} still starts it`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return `setup cannot read ${file} (${(e as NodeJS.ErrnoException).code}), so it may start it`;
    }
  }
  const lp = managedLauncherPath(ctx.home, ctx.realHome);
  for (const file of [lp, backupPath(lp)]) {
    const lr = launcherFileRefs(file);
    if (lr.unknown) return `setup cannot read ${file} (${lr.error ?? "error"}), so it may start it`;
    if (lr.refs.some((r) => pathMatchesDir(dir, r))) return `${file} still starts it`;
  }
  // Preserve any copy still referenced by an installed managed skill's `.verifyanything.json` marker (S40).
  for (const skillDir of knownSkillPaths(ctx)) {
    if (standInEscape(ctx, skillDir, { followLeaf: false })) continue;
    const markerFile = join(skillDir, MARKER);
    if (standInEscape(ctx, markerFile, { followLeaf: false })) continue;
    try {
      const st = lstatSync(markerFile);
      if (!st.isFile()) continue;
      const parsed: unknown = JSON.parse(readFileSync(markerFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as { package?: unknown; script?: unknown };
        if (obj.package === "verifyanything" && typeof obj.script === "string" && pathMatchesDir(dir, obj.script)) {
          return `${markerFile} still references it`;
        }
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return `setup cannot read ${markerFile} (${code ?? "error"}), so it may reference it`;
    }
  }
  return undefined;
}

/** The skill setup installs for agents it does not configure, when no agent is named. */
function sharedSkillPath(ctx: SetupContext): string {
  return join(ctx.home, ".agents", "skills", SKILL_NAME);
}

/** Whether uninstall has a copy of the skill in ~/.agents/skills to remove. */
export function sharedSkillInstalled(ctx: SetupContext): boolean {
  return skillRemoval("agents", sharedSkillPath(ctx), ctx).length > 0;
}

/**
 * Removes setup's managed CLI launcher when no setup skill will remain after this uninstall, cleans up
 * stale launcher work files or orphaned metadata, and restores any user file displaced by --force.
 */
function launcherRemoval(ctx: SetupContext, removingSkills: readonly string[], removeLauncher: boolean, changingMcp: readonly ClientId[] = []): SetupAction[] {
  const path = managedLauncherPath(ctx.home, ctx.realHome);
  const dir = dirname(path);
  const escaped = standInEscape(ctx, path);
  const st = inspectManagedLauncher(path);
  const backup = backupPath(path);
  const actions: SetupAction[] = [];
  const remainingUser = launcherUser(ctx, removingSkills, changingMcp);
  if (escaped) {
    if (removeLauncher && (st.state === "ours" || present(backup))) {
      actions.push({
        client: "server",
        kind: "remove-launcher",
        method: "remove-file",
        path,
        summary: `Remove the va CLI launcher at ${path}`,
        blocked: escaped,
      });
    }
    return actions;
  }
  if (removeLauncher && st.state === "ours" && !remainingUser) {
    actions.push({
      client: "server",
      kind: "remove-launcher",
      method: "remove-file",
      path,
      summary: present(backup) ? `Remove the va CLI launcher at ${path}, and put back your own file from ${backup}` : `Remove the va CLI launcher at ${path}`,
      backup: present(backup) ? backup : undefined,
    });
    return actions;
  }
  const meta = inspectLauncherMeta(dir);
  // S16 & S18: only clean up orphaned launcher metadata when removing skills and no setup skill remains,
  // and always before restoring any displaced backup launcher at `path`.
  if (removeLauncher && st.state === "none" && meta.state === "ours" && !remainingUser) {
    actions.push({
      client: "server",
      kind: "remove-leftovers",
      method: "remove-file",
      path: meta.path,
      summary: `Delete ${meta.path}, a launcher record left behind after the launcher was removed`,
    });
  }
  if (removeLauncher && st.state === "none" && present(backup) && !remainingUser) {
    actions.push({
      client: "server",
      kind: "restore-launcher",
      method: "move-file",
      path,
      summary: `Put back your own file at ${path} from ${backup}`,
    });
  }
  for (const stale of [...staleLauncherWork(dir), ...staleLauncherLocks(dir)]) {
    actions.push({
      client: "server",
      kind: "remove-leftovers",
      method: "remove-file",
      path: stale,
      summary: `Delete ${stale}, a temp file a setup run left when it was stopped`,
    });
  }
  return actions;
}

/**
 * Whether an unreadable or uneditable config file could plausibly hold an entry setup wrote.
 * A readable file with no mention of `verifyanything` and no `.va.backup`/`.va.created`/`.va.replaced`
 * sidecar was never written by setup, so uninstall skips it rather than blocking forever.
 */
function couldHoldSetupEntry(path: string): boolean {
  if (present(backupPath(path)) || present(createdPath(path)) || present(replacedPath(path))) return true;
  try {
    const raw = readFileSync(path, "utf8");
    return raw.toLowerCase().includes(SERVER_NAME);
  } catch {
    return true;
  }
}

/**
 * The plan to take out what setup added for `clients`. The skill in ~/.agents/skills serves every agent
 * that reads that folder, so it goes only with `agents`: an uninstall that names no agent. With `skill`
 * false, only the MCP entries go and every copy of the skill (and the CLI launcher) stays. With `mcp`
 * false, only the skill (and the CLI launcher once no skill remains) goes and MCP entries stay.
 */
export function planUninstall(ctx: SetupContext, clients: ClientId[], opts: { agents?: boolean; skill?: boolean; mcp?: boolean } = {}): SetupAction[] {
  const skill = opts.skill ?? true;
  const mcp = opts.mcp ?? true;
  const actions: SetupAction[] = [];
  for (const id of clients) {
    const def = CLIENTS[id];
    const path = def.configPath(ctx);
    if (mcp) {
      const escaped = standInEscape(ctx, path);
      const reg = readRegistration(def, ctx);
      if (escaped) {
        if (reg.state !== "none" || present(path)) {
          actions.push({
            client: id,
            kind: "remove-mcp",
            method: def.format === "json" ? "edit-json" : "edit-toml",
            path,
            summary: `Remove the "${SERVER_NAME}" MCP server from ${def.label}`,
            blocked: escaped,
          });
        }
      } else if (reg.state === "ours") {
        const useCli = def.id === "claude-code" && ctx.realHome && which(def.bin!) !== undefined;
        actions.push({
          client: id,
          kind: "remove-mcp",
          method: useCli ? "client-cli" : def.format === "json" ? "edit-json" : "edit-toml",
          path,
          summary: `Remove the "${SERVER_NAME}" MCP server from ${def.label}`,
          commands: useCli ? [[def.bin!, "mcp", "remove", "--scope", "user", SERVER_NAME]] : undefined,
          // The file holds setup's entry, so uninstall only points at a backup an earlier setup took.
          backup: existsSync(backupPath(path)) ? backupPath(path) : undefined,
          created: useCli || !existsSync(createdPath(path)) ? undefined : createdPath(path),
        });
      } else if (reg.state === "unreadable" || reg.state === "uneditable") {
        // Only block uninstall when the file could actually contain setup's entry (mentions
        // verifyanything, cannot be read at all, or has a setup sidecar next to it).
        if (couldHoldSetupEntry(path)) {
          const fix =
            reg.state === "unreadable"
              ? `could not be read (${reg.error}). Fix or move the file, then rerun uninstall.`
              : def.format === "toml"
                ? `${reg.error} Uninstall only edits a [mcp_servers.${SERVER_NAME}] table. Take the [mcp_servers.${SERVER_NAME}] tables out by hand, or fix that part of the file, then rerun uninstall.`
                : `${reg.error} Fix that part of the file, then rerun uninstall.`;
          actions.push({
            client: id,
            kind: "remove-mcp",
            method: def.format === "json" ? "edit-json" : "edit-toml",
            path,
            summary: `Remove the "${SERVER_NAME}" MCP server from ${def.label}`,
            blocked: `${path} ${fix}`,
          });
        }
      } else {
        const leftover = leftoverRecord(path);
        if (leftover) {
          actions.push({
            client: id,
            kind: "remove-leftovers",
            method: "remove-file",
            path: leftover,
            summary: leftover.endsWith(".va.backup") ? `Delete ${leftover}: ${path} matches it byte for byte` : `Delete ${leftover}: ${path} is gone`,
          });
        }
      }
      if (!escaped) {
        for (const tmp of strayTemps(path)) {
          if (!standInEscape(ctx, tmp, { followLeaf: false })) {
            actions.push({ client: id, kind: "remove-leftovers", method: "remove-file", path: tmp, summary: `Delete ${tmp}, a temp file a setup run left when it was stopped` });
          }
        }
      }
    }
    if (skill) actions.push(...skillRemoval(id, join(def.skillRoot(ctx), SKILL_NAME), ctx));
  }
  if (opts.agents && skill) actions.push(...skillRemoval("agents", sharedSkillPath(ctx), ctx));
  const changing = actions.filter((a) => a.kind === "remove-mcp" && !a.blocked).map((a) => a.client as ClientId);
  const removingSkills = actions
    .filter((a) => a.kind === "remove-skill" && !a.blocked && !/\.va\.(?:tmp|old)(?:-\d+-[0-9a-f]{8})?$/.test(a.path))
    .map((a) => a.path);
  const launcherActions = launcherRemoval(ctx, removingSkills, skill, changing);
  actions.push(...launcherActions);
  const launcherRemoved = launcherActions.some((a) => a.kind === "remove-launcher" && !a.blocked);
  actions.push(...copyRemovals(ctx, changing, { launcherRemoved, updatingSkills: removingSkills }), ...journalLeftover(ctx));
  return actions;
}

/**
 * True when `<dest>.va.tmp`, the folder older versions of setup built the skill in, holds something
 * setup did not put there. A killed run left that folder with the marker, which setup writes first, or empty.
 */
function stagingIsForeign(dest: string): boolean {
  const tmp = `${dest}.va.tmp`;
  if (!present(tmp)) return false;
  try {
    if (lstatSync(tmp).isSymbolicLink()) return true;
    return !existsSync(join(tmp, MARKER)) && readdirSync(tmp).length > 0;
  } catch {
    return true;
  }
}

/**
 * Removes the skill setup installed at `dest` and the unfinished copies killed runs left near it, and
 * puts back a folder of the person's that a killed run had moved aside.
 */
function skillRemoval(client: ClientId | "agents", dest: string, ctx: SetupContext): SetupAction[] {
  const actions: SetupAction[] = [];
  const st = skillState(dest);
  const backup = skillBackupPath(dest);
  const escaped = standInEscape(ctx, dest, { followLeaf: false }) ?? standInEscape(ctx, backup, { followLeaf: false });
  if (escaped) {
    if (st.state === "ours") {
      actions.push({ client, kind: "remove-skill", method: "remove-dir", path: dest, summary: `Remove the ${SKILL_NAME} skill from ${dest}`, blocked: escaped });
    } else if (st.state === "none" && present(backup) && !isEditedCopy(backup)) {
      actions.push({ client, kind: "restore-skill", method: "move-dir", path: dest, summary: `Put back your own folder at ${dest} from ${backup}`, blocked: escaped });
    }
    return actions;
  }
  if (st.state === "ours") {
    // Uninstall takes out setup's folder whole. Say so when the person changed it.
    const what = st.edited ? `the ${SKILL_NAME} skill from ${dest}, with the changes made in it after setup installed it` : `the ${SKILL_NAME} skill from ${dest}`;
    const summary = !present(backup)
      ? `Remove ${what}`
      : isEditedCopy(backup)
        ? `Remove ${what}. Your edited copy at ${backup} stays`
        : `Remove ${what}, and put back your own folder from ${backup}`;
    actions.push({ client, kind: "remove-skill", method: "remove-dir", path: dest, summary });
  }
  const tmp = `${dest}.va.tmp`;
  // The legacy staging folder goes with setup's folder when that is there; on its own it needs the marker.
  const leftovers = [...(st.state !== "ours" && !stagingIsForeign(dest) && existsSync(join(tmp, MARKER)) ? [tmp] : []), ...staleWorkDirs(dest, standInRealHome(ctx))];
  for (const path of leftovers) {
    if (!standInEscape(ctx, path, { followLeaf: false })) {
      actions.push({ client, kind: "remove-skill", method: "remove-dir", path, summary: `Remove the unfinished copy of the ${SKILL_NAME} skill a killed run left at ${path}` });
    }
  }
  // A run killed after it moved the person's folder aside, before its own copy was in place.
  if (st.state === "none" && present(backup) && !isEditedCopy(backup)) {
    actions.push({ client, kind: "restore-skill", method: "move-dir", path: dest, summary: `Put back your own folder at ${dest} from ${backup}` });
  }
  return actions;
}

/**
 * A record an earlier uninstall left when it was killed after its last change: a backup the file
 * now matches byte for byte, or the record of a file setup created that is gone. Anything else
 * may still be the only copy of the person's original, and stays.
 */
function leftoverRecord(path: string): string | undefined {
  const backup = backupPath(path);
  if (existsSync(backup)) return existsSync(path) && readFileSync(path).equals(readFileSync(backup)) ? backup : undefined;
  const created = createdPath(path);
  return existsSync(created) && !existsSync(path) ? created : undefined;
}

function cliCommands(def: ClientDef, state: Registration["state"], launcher: Launcher): string[][] {
  const commands: string[][] = [];
  if (state !== "none") commands.push([def.bin!, "mcp", "remove", "--scope", "user", SERVER_NAME]);
  commands.push([def.bin!, "mcp", "add", "--scope", "user", SERVER_NAME, "--", launcher.command, ...launcher.args]);
  return commands;
}

const TOML_ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };

/**
 * Reads a TOML string or an array of strings, the forms command and args take: basic "..." and literal
 * '...' strings, and arrays that span lines, with comments and a trailing comma. Anything else, a
 * multi-line string included, gives undefined.
 */
function tomlStrings(src: string): string | string[] | undefined {
  let i = 0;
  const skip = (newlines: boolean): void => {
    while (i < src.length) {
      if (src[i] === " " || src[i] === "\t" || (newlines && (src[i] === "\n" || src[i] === "\r"))) i++;
      else if (src[i] === "#") while (i < src.length && src[i] !== "\n") i++;
      else return;
    }
  };
  const string = (): string | undefined => {
    const quote = src[i];
    if ((quote !== '"' && quote !== "'") || src.startsWith(quote.repeat(3), i)) return undefined;
    let out = "";
    for (i++; i < src.length && src[i] !== "\n"; i++) {
      const c = src[i]!;
      if (c === quote) {
        i++;
        return out;
      }
      if (c !== "\\" || quote === "'") {
        out += c;
        continue;
      }
      const e = src[++i] ?? "";
      if (e in TOML_ESCAPES) out += TOML_ESCAPES[e];
      else if (e === "u" || e === "U") {
        const hex = src.slice(i + 1, i + 1 + (e === "u" ? 4 : 8));
        const code = /^[0-9a-fA-F]+$/.test(hex) && hex.length === (e === "u" ? 4 : 8) ? parseInt(hex, 16) : NaN;
        if (!(code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return undefined;
        out += String.fromCodePoint(code);
        i += hex.length;
      } else return undefined;
    }
    return undefined;
  };
  skip(false);
  let value: string | string[] | undefined;
  if (src[i] !== "[") value = string();
  else {
    const items: string[] = [];
    for (i++; ; ) {
      skip(true);
      if (src[i] === "]") break;
      const item = string();
      if (item === undefined) return undefined;
      items.push(item);
      skip(true);
      if (src[i] === ",") i++;
      else if (src[i] !== "]") return undefined;
    }
    i++;
    value = items;
  }
  skip(false);
  return i >= src.length || src[i] === "\r" || src[i] === "\n" ? value : undefined;
}

/**
 * Reads command and args from setup's table, `block`, as Codex does: a value may span lines, as an
 * args array a formatter wrapped does, and may use either kind of TOML string. A field in any other
 * form is undefined, so the entry counts as not ours.
 */
export function parseTomlEntry(block: string): { command?: string; args?: string[] } {
  const scan = scanToml(block);
  const out: { command?: string; args?: string[] } = {};
  for (const [i, key] of scan.keys) {
    const name = key.length === 1 ? key[0] : undefined;
    if ((name !== "command" && name !== "args") || name in out) continue;
    let to = i + 1;
    while (to < scan.lines.length && scan.kinds[to] === "value") to++;
    const first = TOML_KEY_LINE.exec(scan.lines[i]!.replace(/\r$/, ""))![2]!;
    const value = tomlStrings([first, ...scan.lines.slice(i + 1, to)].join("\n"));
    if (name === "command") out.command = typeof value === "string" ? value : undefined;
    else out.args = Array.isArray(value) ? value : undefined;
  }
  return out;
}

/**
 * Records what the file was before setup first changes it, so uninstall can give it back. For a file
 * that exists, that is a backup: taken once and kept until uninstall restores it, so it must be whole,
 * and it must be the person's, never a file that already holds setup's entry. For a file setup is
 * about to create, it is a record that the file did not exist, with the folders setup makes for it.
 */
function takeFirstRecord(ctx: SetupContext, action: SetupAction): void {
  if (action.kind !== "register-mcp") return;
  const backup = backupPath(action.path);
  const created = createdPath(action.path);
  if (existsSync(backup) || existsSync(created)) return;
  // Write each record to a temp file, then rename it, so a run killed mid-write leaves no partial record for the next run to keep.
  if (!existsSync(action.path)) {
    // The claude CLI creates and owns ~/.claude.json: no note, so uninstall never deletes it.
    if (usesCli(CLIENTS[action.client as ClientId], ctx)) return;
    const dir = dirname(linkTarget(action.path));
    const folders = [...new Set([...foldersToMake(ctx, dirname(action.path)), ...foldersToMake(ctx, dir)])];
    mkdirSync(dir, { recursive: true });
    mkdirSync(dirname(action.path), { recursive: true });
    const note = { note: `va setup created ${action.path}. va uninstall deletes it, this record, and these folders if they are empty.`, folders };
    writeExclusiveTemp(`${created}.tmp`, JSON.stringify(note, null, 2) + "\n");
    renameSync(`${created}.tmp`, created);
    return;
  }
  if (readRegistration(CLIENTS[action.client as ClientId], ctx).state === "ours") return;
  copyToExclusiveTemp(action.path, `${backup}.tmp`);
  renameSync(`${backup}.tmp`, backup);
}

/** The file a path names after following symlinks, even to a file that does not exist yet. */
function linkTarget(path: string): string {
  return resolvePathFollowingSymlinks(path);
}

/**
 * Writes the whole file or nothing: a temp file next to it, then a rename. The rename replaces the
 * file it lands on, so write to the file a symlink points at (configs kept in a dotfiles repo stay
 * linked, even when the link's target does not exist yet), and give the temp file the old file's
 * permissions (a private config stays private).
 */
function atomicWrite(path: string, text: string | Buffer): void {
  const target = linkTarget(path);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.va.tmp`;
  const mode = existsSync(target) ? statSync(target).mode & 0o7777 : undefined;
  // Create the temp file with the final permissions, so secrets are never readable by others, even briefly.
  writeExclusiveTemp(tmp, text, mode);
  renameSync(tmp, target);
}

/** Adds or replaces setup's entry, and changes no other byte. */
function editJson(path: string, key: string, entry: unknown, opts: JsonEditOptions): void {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  atomicWrite(path, setServer(text, key, SERVER_NAME, entry, opts));
}

/**
 * Points setup's existing entry at a new launcher. It sets the command and args, adds the settings
 * setup writes that the entry lacks, and keeps every other byte, so the person's settings stay.
 */
function relaunch(def: ClientDef, path: string, launcher: Launcher): void {
  const text = readFileSync(path, "utf8");
  let next: string;
  try {
    const { command, args, ...defaults } = def.entry(launcher) as Record<string, unknown>;
    next = def.format === "json" ? updateServer(text, def.serversKey!, SERVER_NAME, { command, args }, defaults, jsonOpts(def)) : tomlRelaunched(text, launcher);
  } catch (e) {
    throw new Error(`${path} ${(e as Error).message}`);
  }
  if (next !== text) atomicWrite(path, next);
}

/**
 * The text with the command and args lines of setup's table set to `launcher`, and the settings setup
 * writes added where the table lacks them. Every other line stays, the person's settings included.
 */
function tomlRelaunched(text: string, launcher: Launcher): string {
  const scan = scanToml(text);
  if (scan.problem) throw new Error(scan.problem);
  if (!scan.block) throw new Error(`has no [mcp_servers.${SERVER_NAME}] table to update.`);
  const { start, main } = scan.block;
  const cr = text.includes("\r\n") ? "\r" : "";
  const lines = [...scan.lines];
  const wanted: Record<string, string> = { command: JSON.stringify(launcher.command), args: JSON.stringify(launcher.args) };
  const spans: { key: string; from: number; to: number }[] = [];
  const present = new Set<string>();
  for (let i = start + 1; i < main; i++) {
    const key = scan.keys.get(i);
    if (key?.length === 1) present.add(TOML_ALIASES[key[0]!] ?? key[0]!);
    if (key?.length !== 1 || !(key[0]! in wanted)) continue;
    // A value that spans lines, such as an args array the person wrapped, goes with its key.
    let to = i + 1;
    while (to < main && scan.kinds[to] === "value") to++;
    spans.push({ key: key[0]!, from: i, to });
  }
  // Setup's other settings the table lacks go after its last key, before any blank lines and sub-tables.
  let end = main;
  while (end > start + 1 && (scan.kinds[end - 1] === "blank" || scan.kinds[end - 1] === "comment")) end--;
  insertLines(lines, end, TOML_SETTINGS.filter(([k]) => !present.has(k)).flatMap(([, l]) => l), cr);
  // Bottom up, so the indexes above each edit stay right.
  for (const { key, from, to } of spans.sort((a, b) => b.from - a.from)) {
    const line = lines[from]!.replace(/\r$/, "");
    const indent = /^\s*/.exec(line)![0];
    // A comment after a one-line value stays on its line.
    const comment = to === from + 1 ? trailingComment(line.slice(line.indexOf("=") + 1)) : "";
    const eol = lines[to - 1]!.endsWith("\r") ? "\r" : "";
    lines.splice(from, to - from, `${indent}${key} = ${wanted[key]}${comment}${eol}`);
  }
  // A command or args the table lacks goes right under its header.
  insertLines(lines, start + 1, Object.keys(wanted).filter((k) => !present.has(k)).map((k) => `${k} = ${wanted[k]}`), cr);
  return lines.join("\n");
}

/** Inserts whole lines before line `at`, ending each the way the file ends its lines. */
function insertLines(lines: string[], at: number, add: string[], cr: string): void {
  if (!add.length) return;
  // Past the last line of a file with no final newline: that line gets one, and the new last line does not.
  const atEnd = at === lines.length;
  if (atEnd && at > 0 && cr && !lines[at - 1]!.endsWith("\r")) lines[at - 1] += cr;
  lines.splice(at, 0, ...add.map((l, i) => l + (atEnd && i === add.length - 1 ? "" : cr)));
}

/** The comment that ends a one-line TOML value, with the spaces before it, or "". */
function trailingComment(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "#") return value.slice(value.slice(0, i).trimEnd().length);
    if (c === '"' || c === "'") {
      const end = c === '"' ? /(?:[^"\\]|\\.)*"/y : /[^']*'/y;
      end.lastIndex = i + 1;
      i = end.test(value) ? end.lastIndex - 1 : value.length;
    }
  }
  return "";
}

/**
 * Older spellings Codex still reads for one of setup's settings. Codex takes startup_timeout_sec over
 * startup_timeout_ms, so a table that sets the second must not get the first added.
 */
const TOML_ALIASES: Record<string, string> = { startup_timeout_ms: "startup_timeout_sec" };

/** The settings setup writes into its Codex table after command and args, by key, with a comment that goes with one. */
const TOML_SETTINGS: [string, string[]][] = [
  ["startup_timeout_sec", ["startup_timeout_sec = 30"]],
  ["tool_timeout_sec", ["# Fail-first runs execute your test suite twice; give tools room to finish.", "tool_timeout_sec = 1800"]],
];

function tomlBlockText(launcher: Launcher): string[] {
  return [`[mcp_servers.${SERVER_NAME}]`, `command = ${JSON.stringify(launcher.command)}`, `args = ${JSON.stringify(launcher.args)}`, ...TOML_SETTINGS.flatMap(([, lines]) => lines)];
}

/** Replaces, adds, or removes setup's table, and changes no other line. */
function editToml(path: string, replacement: string[] | undefined): void {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  let next: string;
  try {
    next = tomlEdited(text, replacement);
  } catch (e) {
    throw new Error(`${path} ${(e as Error).message}`);
  }
  if (next !== text) atomicWrite(path, next);
}

/**
 * Puts `ours` in place of lines [start, end), or with no `ours` cuts them out, so that no blank line
 * sits next to another one or starts or ends the file because of it.
 */
function spliceLines(lines: string[], start: number, end: number, ours: string[] | undefined): string[] {
  const blank = (l: string | undefined): boolean => l !== undefined && /^\s*$/.test(l);
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  if (!ours && blank(before.at(-1)) && (after.length === 0 || blank(after[0]))) before.pop();
  else if (!ours && before.length === 0 && blank(after[0])) after.shift();
  // The cut lines ended a file with no final newline: so does the line now last, without its "\r".
  if (!ours && after.length === 0 && before.length) before.push(before.pop()!.replace(/\r$/, ""));
  // Setup's last line carries the file's "\r"; if the table ended the file, end that line fully.
  if (ours && after.length === 0) after.push("");
  return [...before, ...(ours ?? []), ...after];
}

/**
 * The text with setup's table replaced by `replacement`, or with no replacement taken out. Either way
 * every sub-table of the old entry goes with it, wherever it sits in the file, so the new entry starts
 * clean and an uninstall leaves no [mcp_servers.verifyanything.*] table behind.
 */
function tomlEdited(text: string, replacement: string[] | undefined): string {
  const scan = scanToml(text);
  if (scan.problem) throw new Error(scan.problem);
  // Match the file's line endings. Split on "\n", lines keep their "\r".
  const cr = text.includes("\r\n") ? "\r" : "";
  const ours = replacement?.map((l) => l + cr);
  let next: string;
  if (scan.block) {
    const cuts = [{ ...scan.block, ours }, ...(scan.detached ?? []).map((d) => ({ ...d, ours: undefined }))];
    // Bottom up, so the indexes above each cut stay right.
    let lines = scan.lines;
    for (const c of cuts.sort((a, b) => b.start - a.start)) lines = spliceLines(lines, c.start, c.end, c.ours);
    next = lines.join("\n");
  } else {
    if (!ours) return text;
    const eol = cr + "\n";
    const lead = text === "" ? "" : (text.endsWith("\n") ? "" : eol) + eol;
    // Each of setup's lines already ends with the file's "\r", if it has one.
    next = text + lead + ours.join("\n") + "\n";
  }
  // Never hand back a file Codex would refuse: read the result as setup would read it next time.
  const check = scanToml(next);
  let wrong = check.problem;
  if (!wrong && replacement && !check.block) wrong = `would have no [mcp_servers.${SERVER_NAME}] table after the edit.`;
  if (!wrong && !replacement && check.block) wrong = `would still have a [mcp_servers.${SERVER_NAME}] table after the edit.`;
  if (wrong) throw new Error(`${wrong} Setup changed nothing. Edit the [mcp_servers.${SERVER_NAME}] tables by hand.`);
  return next;
}

/** The config text with setup's entry taken out, and with a servers object setup created, if it is now empty. */
function withoutEntry(def: ClientDef, text: string, dropServers: boolean): string {
  return def.format === "json" ? removeServer(text, def.serversKey!, SERVER_NAME, { dropEmptyServers: dropServers, ...jsonOpts(def) }) : tomlEdited(text, undefined);
}

/** What setup would write into `original`, given the entry `text` holds now. */
function withEntryFrom(def: ClientDef, original: string, text: string): string | undefined {
  try {
    if (def.format === "json") {
      const opts = jsonOpts(def);
      const found = findServer(readJsonConfig(text, opts).root, def.serversKey!, SERVER_NAME);
      return "entry" in found && found.entry ? setServer(original, def.serversKey!, SERVER_NAME, nodeValue(found.entry), opts) : undefined;
    }
    const scan = scanToml(text);
    if (!scan.block) return undefined;
    const { command, args } = parseTomlEntry(scan.lines.slice(scan.block.start, scan.block.main).join("\n"));
    return command !== undefined && args !== undefined ? tomlEdited(original, tomlBlockText({ kind: "local", command, args })) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes setup's entry out of a config it edited or created, and gives back what was there before when
 * nothing else changed. Returns the message for the person.
 */
function removeEntry(ctx: SetupContext, def: ClientDef, path: string, sweep: (dirs: string[]) => void): string {
  const text = readFileSync(path, "utf8");
  const backup = backupPath(path);
  const created = createdPath(path);
  const original = existsSync(backup) ? readFileSync(backup) : undefined;
  const madeFile = !original && existsSync(created);
  const originalText = original?.toString("utf8");
  // A servers object is setup's when the file had none before setup, or setup created the file.
  const dropServers = madeFile || (originalText !== undefined && def.format === "json" && !hasServers(originalText, def.serversKey!, jsonOpts(def)));
  let next: string;
  try {
    next = withoutEntry(def, text, dropServers);
  } catch (e) {
    throw new Error(`${path} ${(e as Error).message}`);
  }
  // Temp copies a killed setup run left.
  for (const tmp of [`${backup}.tmp`, `${created}.tmp`]) rmSync(tmp, { force: true });
  if (madeFile && (def.format === "json" ? next.trim() === "{}" : next.trim() === "")) {
    rmSync(linkTarget(path), { force: true });
    const folders = recordedDirs(created, ctx);
    sweep(folders);
    // The record is the only list of the agent's folder setup made, such as ~/.codex. Setup's skill may
    // still sit in it (uninstall --no-skill): its marker takes the folder over, so the skill's own
    // uninstall removes it later.
    handFoldersToSkill(ctx, join(def.skillRoot(ctx), SKILL_NAME), folders);
    rmSync(created, { force: true });
    return `removed, and deleted ${path}: setup had created it`;
  }
  // Nothing but setup's entry changed since the backup: write the backup's bytes back.
  const unchanged = originalText !== undefined && (next === originalText || withEntryFrom(def, originalText, text) === text);
  atomicWrite(path, unchanged ? original! : next);
  // Delete the backup only once the file on disk matches it byte for byte.
  if (original && readFileSync(path).equals(original)) {
    rmSync(backup, { force: true });
    return `removed; restored ${path} byte for byte and deleted ${backup}`;
  }
  // The record stays until the file matches it: here, until the file setup created is gone.
  if (madeFile) return `removed. Kept ${path}: it holds other settings now`;
  if (original) return `removed. Kept ${backup}: ${path} changed after setup, so the backup no longer matches it. Delete the backup once you have checked the file`;
  return "removed";
}

/** Adds the folders among `folders` that hold setup's skill at `dest` to its marker, written whole through a temp file beside the skill folder. */
function handFoldersToSkill(ctx: SetupContext, dest: string, folders: string[]): void {
  if (standInEscape(ctx, dest, { followLeaf: false })) return;
  const holding = folders.filter((d) => dest.startsWith(d + sep));
  if (!holding.length || skillState(dest).state !== "ours") return;
  const marker = join(dest, MARKER);
  try {
    const record = JSON.parse(readFileSync(marker, "utf8")) as { folders?: unknown };
    const known = Array.isArray(record.folders) ? record.folders.filter((d): d is string => typeof d === "string") : [];
    record.folders = [...new Set([...holding, ...known])];
    // The temp file sits next to the skill folder: one left inside it would read as a change to the skill.
    const tmp = join(dirname(dest), `.${basename(dest)}.marker.va.tmp`);
    writeExclusiveTemp(tmp, JSON.stringify(record, null, 2) + "\n");
    renameSync(tmp, marker);
  } catch {
    // A marker setup cannot read or write: the folder stays, as before.
  }
}

/**
 * After `claude mcp remove`, which rewrites the file itself: delete the backup if the file matches it
 * byte for byte, and otherwise keep it and say where it is.
 */
function dropMatchingBackup(path: string): string {
  const backup = backupPath(path);
  if (!existsSync(backup)) return "removed";
  if (existsSync(path) && readFileSync(path).equals(readFileSync(backup))) {
    rmSync(backup, { force: true });
    return `removed; restored ${path} byte for byte and deleted ${backup}`;
  }
  return `removed. Kept ${backup}: ${path} changed after setup, so the backup no longer matches it. Delete the backup once you have checked the file`;
}

/** Removes the folders setup created, deepest first, if they are empty now. */
function removeEmptyDirs(dirs: string[]): void {
  for (const d of [...new Set(dirs)].sort((a, b) => b.length - a.length)) {
    try {
      if (readdirSync(d).length === 0) rmdirSync(d);
    } catch {
      // Gone already, or not a folder: leave it.
    }
  }
}

export interface ActionResult {
  action: SetupAction;
  ok: boolean;
  message: string;
}

type Recheck = { stop: { ok: boolean; message: string } } | { reg?: Registration };

/**
 * The person may take minutes to approve a plan, and may edit the files meanwhile. Decide again from
 * what is on disk now, so apply never acts on a file the plan did not see.
 */
function actionEscape(ctx: SetupContext, action: SetupAction): string | undefined {
  if (ctx.realHome) return undefined;
  switch (action.kind) {
    case "register-mcp":
    case "remove-mcp":
    case "install-launcher":
    case "remove-launcher":
    case "restore-launcher":
    case "install-copy":
      return standInEscape(ctx, action.path);
    case "install-skill":
    case "remove-skill":
    case "restore-skill": {
      const work = /\.va\.(?:tmp|old)-\d+-[0-9a-f]{8}$/.test(action.path);
      return work
        ? standInEscape(ctx, action.path, { followLeaf: false })
        : (standInEscape(ctx, action.path, { followLeaf: false }) ?? standInEscape(ctx, skillBackupPath(action.path), { followLeaf: false }));
    }
    case "remove-copy":
    case "restore-copy":
    case "remove-leftovers":
      return standInEscape(ctx, action.path, { followLeaf: false });
  }
}

function recheck(ctx: SetupContext, action: SetupAction): Recheck {
  const escaped = actionEscape(ctx, action);
  if (escaped) return { stop: { ok: false, message: escaped } };
  if (action.kind === "register-mcp" || action.kind === "remove-mcp") {
    const def = CLIENTS[action.client as ClientId];
    const currentPath = def.configPath(ctx);
    // S6: never read a newly selected config (e.g. Claude switching between ~/.claude.json and ~/.claude/.config.json)
    // and then write to the stale planned path.
    if (currentPath !== action.path) {
      if (action.kind === "register-mcp" && (action.refreshOnly || action.recordOnly)) {
        return { stop: { ok: true, message: `skipped: ${def.label}'s active config moved from ${action.path} to ${currentPath} after the plan` } };
      }
      return {
        stop: {
          ok: false,
          message: `After the plan was shown, ${def.label}'s active config moved from ${action.path} to ${currentPath}. Nothing was changed. Rerun ${action.kind === "remove-mcp" ? "uninstall" : "setup"}.`,
        },
      };
    }
    if (action.kind === "register-mcp" && !action.refreshOnly && !action.recordOnly) {
      const linkProblem = configLinkProblem(action.path);
      if (linkProblem) return { stop: { ok: false, message: linkProblem } };
    }
    const reg = readRegistration(def, ctx);
    if (action.kind === "register-mcp" && action.recordOnly) {
      if (reg.state === "ours" && !reg.disabled && sameEntry(def.format === "json" ? reg.entry : parseTomlEntry(String(reg.entry)), def.entry(ctx.launcher))) {
        return { stop: { ok: true, message: "already up to date" } };
      }
      return { stop: { ok: true, message: `skipped: ${action.path} changed after the plan and was left untouched` } };
    }
    if (action.kind === "register-mcp" && action.refreshOnly) {
      if ("error" in reg) return { stop: { ok: true, message: `skipped: ${action.path} changed after the plan and was left untouched` } };
      if (reg.state === "none") return { stop: { ok: true, message: "skipped: MCP entry was removed after the plan" } };
      if (reg.state === "foreign") return { stop: { ok: true, message: `skipped: "${SERVER_NAME}" in ${action.path} changed after the plan and setup did not create it` } };
      if (reg.disabled) return { stop: { ok: true, message: `skipped: "${SERVER_NAME}" in ${action.path} was turned off after the plan` } };
      if (!isRecognizedRefreshEntry(def, reg.entry, ctx)) {
        return { stop: { ok: true, message: `skipped: "${SERVER_NAME}" in ${action.path} is not a standard setup launch command` } };
      }
      if (sameEntry(def.format === "json" ? reg.entry : parseTomlEntry(String(reg.entry)), def.entry(ctx.launcher))) {
        return { stop: { ok: true, message: "already up to date" } };
      }
      return { reg };
    }
    // Any state that carries an error means setup cannot read or safely edit the file now.
    if ("error" in reg) {
      const { state, error }: { state: string; error: string } = reg;
      const why = state === "unreadable" ? `could not be read (${error}).` : error;
      return { stop: { ok: false, message: `${action.path} ${why} Nothing was changed.` } };
    }
    if (action.kind === "remove-mcp") {
      if (reg.state === "none") return { stop: { ok: true, message: "already removed" } };
      if (reg.state === "foreign") return { stop: { ok: false, message: `The "${SERVER_NAME}" server in ${action.path} changed after the plan and setup did not create it. It was left in place.` } };
      return {};
    }
    if (reg.state === "foreign" && !action.force) {
      return { stop: { ok: false, message: `After the plan was shown, ${action.path} gained a "${SERVER_NAME}" server that setup did not create. Nothing was changed. Rerun setup to see it.` } };
    }
    if ("disabled" in reg && reg.disabled) return { stop: { ok: false, message: `After the plan was shown, ${reg.disabled.setupMessage} Nothing was changed.` } };
    if (reg.state === "ours" && sameEntry(def.format === "json" ? reg.entry : parseTomlEntry(String(reg.entry)), def.entry(ctx.launcher))) {
      return { stop: { ok: true, message: "already up to date" } };
    }
    return { reg };
  }
  if (action.kind === "install-launcher" || action.kind === "remove-launcher") {
    const st = inspectManagedLauncher(action.path);
    const meta = inspectLauncherMeta(dirname(action.path));
    if (st.state === "unreadable") {
      return { stop: { ok: false, message: `${st.path} could not be read (${st.error}). Nothing was changed.` } };
    }
    if (action.kind === "remove-launcher") {
      if (st.state === "none") return { stop: { ok: true, message: "already removed" } };
      if (st.state === "foreign") return { stop: { ok: false, message: `${action.path} changed after the plan and setup did not create it. It was left in place.` } };
      return {};
    }
    if (meta.state === "foreign") {
      return { stop: { ok: false, message: `${meta.path} exists and setup did not create it. Nothing was changed. Move it, then rerun setup.` } };
    }
    if (meta.state === "unreadable") {
      return { stop: { ok: false, message: `${meta.path} could not be read (${meta.error}). Nothing was changed.` } };
    }
    if (st.state === "foreign" && !action.force) {
      return { stop: { ok: false, message: `After the plan was shown, ${action.path} appeared and setup did not create it. Nothing was changed. Move it, or rerun with --force.` } };
    }
    return {};
  }
  if (action.kind === "remove-leftovers" && action.path === journalPath(ctx)) return {};
  if (action.kind === "remove-leftovers" && isLauncherLockName(action.path)) {
    const lockState = inspectLauncherLock(action.path);
    if (lockState === "none") return { stop: { ok: true, message: "already removed" } };
    if (lockState === "live") return { stop: { ok: true, message: "skipped: lock is in use by another process" } };
    if (lockState === "foreign") return { stop: { ok: false, message: `${action.path} is not a stale setup lock, so it was left in place.` } };
    return {};
  }
  if (action.kind === "remove-leftovers" && isLauncherWorkName(action.path)) {
    if (!present(action.path)) return { stop: { ok: true, message: "already removed" } };
    if (!isStaleLauncherWork(action.path)) {
      return { stop: { ok: false, message: `${action.path} changed after the plan and is not a stale setup temp file, so it was left in place.` } };
    }
    return {};
  }
  if (action.kind === "remove-leftovers" && (/\.va(\.backup|\.created)?\.tmp$/.test(action.path) || isStaleWork(action.path))) return {};
  if (action.kind === "remove-leftovers" && basename(action.path) === LAUNCHER_META) {
    const user = launcherUser(ctx);
    if (user) {
      return { stop: { ok: true, message: `kept: ${user} still uses it` } };
    }
    if (inspectManagedLauncher(managedLauncherPath(ctx.home, ctx.realHome)).state !== "none") {
      return { stop: { ok: false, message: `${managedLauncherPath(ctx.home, ctx.realHome)} exists again, so ${action.path} was left in place.` } };
    }
    if (inspectLauncherMeta(dirname(action.path)).state !== "ours") {
      return { stop: { ok: false, message: `${action.path} changed after the plan and is not setup's record, so it was left in place.` } };
    }
    return {};
  }
  if (action.kind === "remove-leftovers") {
    const config = action.path.replace(/\.va\.(backup|created)$/, "");
    if (leftoverRecord(config) !== action.path) return { stop: { ok: false, message: `${config} changed after the plan, so ${action.path} was left in place.` } };
    return {};
  }
  if (action.kind === "install-skill" && action.markerOnly) {
    const dir = dirname(action.path);
    const st = skillState(dir);
    if (st.state !== "ours" || holdsWork(st)) {
      return { stop: { ok: true, message: `skipped: ${dir} changed after the plan and was left untouched` } };
    }
    try {
      if (!lstatSync(action.path).isFile()) {
        return { stop: { ok: true, message: `skipped: ${action.path} changed after the plan and was left untouched` } };
      }
    } catch {
      return { stop: { ok: true, message: `skipped: ${action.path} changed after the plan and was left untouched` } };
    }
    return {};
  }
  if (action.kind === "install-skill" && !action.force) {
    const st = skillState(action.path);
    if (st.state === "foreign") return { stop: { ok: false, message: `After the plan was shown, ${action.path} appeared and setup did not install it. Nothing was changed. Move it, or rerun with --force.` } };
    if (holdsWork(st)) return { stop: { ok: false, message: `After the plan was shown, ${action.path} changed. Nothing was changed. Move what you want to keep, or rerun with --force.` } };
  }
  return {};
}

export function applyActions(ctx: SetupContext, actions: SetupAction[]): ActionResult[] {
  if (!actions.length) return [];
  const lockPath = join(realpathOr(ctx.home), ".verifyanything-setup.lock");
  return withSetupLock(lockPath, () => applyActionsLocked(ctx, actions));
}

function copyIntact(ctx: SetupContext, dir: string): boolean {
  const cliScript = join(dir, "dist", "cli.js");
  if (othersCanChange(dir) || (existsSync(cliScript) && othersCanChange(cliScript))) return false;
  const c = ctx.launcher.copy;
  if (c && pathMatchesDir(c.dir, dir, true)) {
    return copyState(planCopy(c.root, c.base)) === "current";
  }
  return isCopy(dir) && copyHasValidHash(dir) && !copyChanged(dir);
}

/**
 * Read-only check for managed skills whose `.verifyanything.json` marker points at a different launcher
 * target than `(launcherPath, target)` and are not covered by a planned `install-skill` update in this run:
 * - `edited`: edited or blocked skills (left untouched and reported on the launcher result).
 * - `unplanned`: unmodified skills installed after the plan was made (S39: block launcher replacement so a
 *   fresh plan includes their marker update before any old copy is pruned).
 */
function inspectUnplannedSkillMarkers(
  ctx: SetupContext,
  skillDirs: readonly string[],
  launcherPath: string,
  target: { node: string; script: string },
  blockedDirs: ReadonlySet<string>,
  plannedSkillUpdates: ReadonlySet<string>,
): { edited: string[]; unplanned: string[] } {
  const edited: string[] = [];
  const unplanned: string[] = [];
  for (const dir of skillDirs) {
    if (standInEscape(ctx, dir, { followLeaf: false })) continue;
    const markerFile = join(dir, MARKER);
    if (standInEscape(ctx, markerFile, { followLeaf: false })) continue;
    try {
      if (!lstatSync(markerFile).isFile()) continue;
      const parsed: unknown = JSON.parse(readFileSync(markerFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (obj.package !== "verifyanything") continue;
      if (obj.launcher === launcherPath && obj.node === target.node && obj.script === target.script) continue;
      const isPlannedUpdate = plannedSkillUpdates.has(resolve(dir)) || plannedSkillUpdates.has(realpathAncestors(dir));
      if (isPlannedUpdate) continue;
      const st = skillState(dir);
      const isBlocked = blockedDirs.has(resolve(dir)) || blockedDirs.has(realpathAncestors(dir));
      if (isBlocked || holdsWork(st)) edited.push(dir);
      else if (st.state === "ours") unplanned.push(dir);
    } catch {
      // Leave unreadable or unexpected markers untouched.
    }
  }
  return { edited, unplanned };
}

/** Records `configPath` in the copy marker if `ctx` uses a managed copy, returning whether it was newly added and any warning note. */
function recordCurrentCopyConfig(ctx: SetupContext, configPath: string): { recorded: boolean; note: string } {
  if (ctx.launcher.kind !== "copy" || !ctx.launcher.copy) return { recorded: false, note: "" };
  const already = copyConfigs(ctx.launcher.copy.dir).some((r) => r === configPath || realpathAncestors(r) === realpathAncestors(configPath));
  try {
    recordConfig(ctx.launcher.copy.dir, configPath);
    return { recorded: !already, note: "" };
  } catch (e) {
    return {
      recorded: false,
      note: `could not record ${configPath} in the copy's marker (${(e as Error).message}), so a run with other agent variables set may not see that it starts the copy`,
    };
  }
}

function applyActionsLocked(ctx: SetupContext, actions: SetupAction[]): ActionResult[] {
  const results: ActionResult[] = [];
  // Folders setup created, to remove at the end if nothing else is left in them: those this run frees,
  // and those a killed run left in the journal. Each goes in the journal before its record is deleted.
  const pending = journalFolders(ctx);
  const sweepList: string[] = [];
  const sweep = (dirs: string[]): void => {
    journal(ctx, dirs);
    sweepList.push(...dirs);
  };
  // Whether this run's copy / managed launcher are ready: installed by this run, or found current.
  let copyReady: boolean | undefined;
  let launcherReady: boolean | undefined;
  const blockedSkillDirs = new Set<string>();
  const plannedSkillUpdates = new Set<string>();
  for (const a of actions) {
    if (a.kind === "install-skill") {
      const skillDir = a.markerOnly ? dirname(a.path) : a.path;
      if (a.blocked) {
        blockedSkillDirs.add(resolve(skillDir));
        blockedSkillDirs.add(realpathAncestors(skillDir));
      } else if (!a.upToDate) {
        plannedSkillUpdates.add(resolve(skillDir));
        plannedSkillUpdates.add(realpathAncestors(skillDir));
      }
    }
  }
  for (const action of actions) {
    if (action.kind === "install-copy" && action.blocked) copyReady = false;
    if (action.kind === "install-launcher" && action.blocked) launcherReady = false;
    if (action.blocked) {
      results.push({ action, ok: false, message: action.blocked });
      continue;
    }
    if (action.upToDate) {
      const escapedUpToDate = actionEscape(ctx, action);
      if (escapedUpToDate) {
        if (action.kind === "install-copy") copyReady = false;
        if (action.kind === "install-launcher") launcherReady = false;
        results.push({ action, ok: false, message: escapedUpToDate });
        continue;
      }
      if (action.kind === "install-copy") {
        if (!copyIntact(ctx, action.path)) {
          copyReady = false;
          results.push({ action, ok: false, message: `After the plan was shown, ${action.path} disappeared or changed. Rerun setup.` });
          continue;
        }
        copyReady = true;
      } else if (action.kind === "install-launcher") {
        if (copyReady === false && ctx.launcher.kind === "copy" && ctx.launcher.copy) {
          launcherReady = false;
          results.push({ action, ok: false, message: `After the plan was shown, the copy at ${ctx.launcher.copy.dir} disappeared or changed. Rerun setup.` });
          continue;
        }
        const live = managedLauncherLive(ctx);
        const plannedTarget = launcherTarget(ctx.launcher);
        if (!live.ok) {
          launcherReady = false;
          results.push({ action, ok: false, message: `After the plan was shown, ${live.reason}. Rerun setup.` });
          continue;
        }
        if (plannedTarget && (live.node !== plannedTarget.node || live.script !== plannedTarget.script)) {
          launcherReady = false;
          results.push({ action, ok: false, message: `After the plan was shown, ${action.path} changed to start a different Verify Anything target. Rerun setup.` });
          continue;
        }
        launcherReady = true;
      } else if (action.kind === "register-mcp") {
        if (copyReady === false && ctx.launcher.kind === "copy" && ctx.launcher.copy) {
          results.push({ action, ok: false, message: `After the plan was shown, the copy at ${ctx.launcher.copy.dir} disappeared or changed. Rerun setup.` });
          continue;
        }
        const now = recheck(ctx, action);
        if ("stop" in now) {
          if (now.stop.ok && now.stop.message === "already up to date") {
            const { recorded, note } = recordCurrentCopyConfig(ctx, action.path);
            const baseMsg = recorded ? "recorded config in copy marker" : "already up to date";
            results.push({ action, ok: true, message: note ? `${baseMsg} (${note})` : baseMsg });
            continue;
          }
          results.push({ action, ...now.stop });
          continue;
        }
        results.push({
          action,
          ok: Boolean(action.refreshOnly),
          message: action.refreshOnly
            ? `skipped: ${action.path} changed after the plan and was left untouched`
            : `After the plan was shown, ${action.path} changed and is no longer up to date. Rerun setup.`,
        });
        continue;
      } else if (action.kind === "install-skill") {
        if (launcherReady === false || (copyReady === false && ctx.launcher.kind === "copy" && ctx.launcher.copy)) {
          results.push({
            action,
            ok: false,
            message: `After the plan was shown, the va CLI launcher or copy it uses became unavailable. Rerun setup.`,
          });
          continue;
        }
        const live = managedLauncherLive(ctx);
        if (!live.ok) {
          results.push({
            action,
            ok: false,
            message: `After the plan was shown, the va CLI launcher is not ready (${live.reason}). Rerun setup.`,
          });
          continue;
        }
        const st = skillState(action.path);
        const lp = managedLauncherPath(ctx.home, ctx.realHome);
        const target = launcherTarget(ctx.launcher);
        if (target && (live.node !== target.node || live.script !== target.script)) {
          results.push({
            action,
            ok: false,
            message: `After the plan was shown, ${lp} changed to start a different Verify Anything target. Rerun setup.`,
          });
          continue;
        }
        const markerNow = readMarker(action.path);
        const markerMatches =
          markerNow.launcher === lp &&
          markerNow.node === live.node &&
          markerNow.script === live.script;
        if (st.state !== "ours" || !st.current || !markerMatches) {
          results.push({ action, ok: false, message: `After the plan was shown, ${action.path} disappeared or changed. Rerun setup.` });
          continue;
        }
      }
      results.push({ action, ok: true, message: "already up to date" });
      continue;
    }
    // An entry or launcher never names a copy that is not there or intact: the install above failed, or it changed since.
    if (action.kind === "register-mcp" && ctx.launcher.kind === "copy" && ctx.launcher.copy && (copyReady === false || !copyIntact(ctx, ctx.launcher.copy.dir))) {
      results.push({ action, ok: false, message: `not registered: the copy it would start is not installed or has changed at ${ctx.launcher.copy.dir}. Fix what the Verify Anything line says, then rerun setup.` });
      continue;
    }
    if (action.kind === "install-launcher" && ctx.launcher.kind === "copy" && ctx.launcher.copy && (copyReady === false || !copyIntact(ctx, ctx.launcher.copy.dir))) {
      launcherReady = false;
      results.push({ action, ok: false, message: `not installed: the copy it would start is not installed or has changed at ${ctx.launcher.copy.dir}. Fix what the Verify Anything line says, then rerun setup.` });
      continue;
    }
    if (action.kind === "install-skill") {
      const live = managedLauncherLive(ctx);
      if (launcherReady === false || (copyReady === false && ctx.launcher.kind === "copy" && ctx.launcher.copy) || !live.ok) {
        results.push({
          action,
          ok: false,
          message: `not installed: the va CLI launcher is not ready (${live.ok ? "failed earlier in this run" : live.reason}). Fix what the Verify Anything line says, then rerun setup.`,
        });
        continue;
      }
    }
    const now = recheck(ctx, action);
    if ("stop" in now) {
      if (action.kind === "install-launcher" && !now.stop.ok) launcherReady = false;
      if (action.kind === "register-mcp" && now.stop.ok && now.stop.message === "already up to date") {
        const { recorded, note } = recordCurrentCopyConfig(ctx, action.path);
        const baseMsg = recorded ? "recorded config in copy marker" : "already up to date";
        now.stop.message = note ? `${baseMsg} (${note})` : baseMsg;
      }
      // The entry went after the plan. A record the file now matches is a leftover; delete it as the plan would have.
      const leftover = action.kind === "remove-mcp" && now.stop.ok ? leftoverRecord(action.path) : undefined;
      if (leftover) {
        if (leftover.endsWith(".va.created")) sweep(recordedDirs(leftover, ctx));
        rmSync(leftover, { force: true });
        now.stop.message += `; deleted ${leftover}`;
      }
      results.push({ action, ...now.stop });
      continue;
    }
    try {
      takeFirstRecord(ctx, action);
      switch (action.kind) {
        case "register-mcp": {
          const def = CLIENTS[action.client as ClientId];
          // Decided from the file as it is now, which may differ from what the plan saw.
          const state = now.reg?.state ?? "none";
          // What the file held before this write, to put back if the readback below fails.
          const direct = state === "ours" || !usesCli(def, ctx);
          const resolvedTarget = direct ? linkTarget(action.path) : undefined;
          const targetExistedBefore = resolvedTarget !== undefined && present(resolvedTarget);
          const pathAccessible = existsSync(action.path);
          if (direct && !pathAccessible && targetExistedBefore) {
            throw new Error(`${action.path} is not accessible, but its resolved target ${resolvedTarget} already exists. Nothing was changed.`);
          }
          // --force over the person's entry, which no record holds: copy the file before replacing it.
          const replaced = state === "foreign" && needsReplacedCopy(action.path) ? keepReplacedCopy(action.path) : undefined;
          const before = direct && pathAccessible ? readFileSync(action.path) : undefined;
          if (state === "ours") {
            relaunch(def, action.path, ctx.launcher);
          } else if (usesCli(def, ctx)) {
            for (const cmd of cliCommands(def, state, ctx.launcher)) {
              try {
                execProgram(cmd[0]!, cmd.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
              } catch (e) {
                // Removing an entry that is not there is fine.
                if (!cmd.includes("remove")) throw e;
              }
            }
          } else if (def.format === "json") {
            editJson(action.path, def.serversKey!, def.entry(ctx.launcher), jsonOpts(def));
          } else {
            editToml(action.path, tomlBlockText(ctx.launcher));
          }
          const after = readRegistration(def, ctx);
          if (after.state !== "ours") {
            // Setup's own write did not read back as its entry: never leave a config the agent may not load.
            const where = action.backup && existsSync(action.backup) ? ` The backup from before setup's first change is at ${action.backup}.` : "";
            if (!direct) throw new Error(`after claude mcp add, ${action.path} does not show the server.${where}`);
            if (before) atomicWrite(action.path, before);
            else if (!targetExistedBefore && resolvedTarget) rmSync(resolvedTarget, { force: true });
            throw new Error(`after writing, ${action.path} did not show the server, so setup put ${action.path} back as it was.${where} Check the file, then rerun setup.`);
          }
          // The copy's marker lists this config, so a later run that sees other agent variables still knows it starts the copy.
          let unrecorded = "";
          if (ctx.launcher.kind === "copy" && ctx.launcher.copy) {
            try {
              recordConfig(ctx.launcher.copy.dir, action.path);
            } catch (e) {
              unrecorded = `could not record ${action.path} in the copy's marker (${(e as Error).message}), so a run with other agent variables set may not see that it starts the copy`;
            }
          }
          const notes = [action.backup && existsSync(action.backup) ? `first backup kept at ${action.backup}` : "", replaced ? `the entry it replaced is saved in ${replaced}` : "", unrecorded].filter(Boolean);
          results.push({ action, ok: true, message: notes.length ? `done (${notes.join("; ")})` : "done" });
          break;
        }
        case "remove-mcp": {
          const def = CLIENTS[action.client as ClientId];
          if (action.method === "client-cli") {
            for (const cmd of action.commands ?? []) execProgram(cmd[0]!, cmd.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
            results.push({ action, ok: true, message: dropMatchingBackup(action.path) });
          } else {
            results.push({ action, ok: true, message: removeEntry(ctx, def, action.path, sweep) });
          }
          break;
        }
        case "remove-leftovers": {
          // The journal's folders are already on the list, and it is deleted once the run ends.
          if (action.path === journalPath(ctx)) {
            results.push({ action, ok: true, message: "done" });
            break;
          }
          if (isLauncherLockName(action.path)) {
            const cleared = clearStaleLockFile(action.path);
            results.push({ action, ok: true, message: cleared ? "deleted" : present(action.path) ? "skipped: lock is now in use" : "already removed" });
            break;
          }
          if (isLauncherWorkName(action.path)) {
            if (!present(action.path)) {
              results.push({ action, ok: true, message: "already removed" });
              break;
            }
            if (!isStaleLauncherWork(action.path)) {
              results.push({ action, ok: false, message: `${action.path} changed after the plan and is not a stale setup temp file, so it was left in place.` });
              break;
            }
            rmSync(action.path, { force: true });
            results.push({ action, ok: true, message: "deleted" });
            break;
          }
          if (basename(action.path) === LAUNCHER_META) {
            const dir = dirname(action.path);
            const outcome = existsSync(dir)
              ? withLauncherLock(dir, (): { ok: boolean; message: string } => {
                  const user = launcherUser(ctx);
                  if (user) return { ok: true, message: `kept: ${user} still uses it` };
                  const lp = managedLauncherPath(ctx.home, ctx.realHome);
                  if (inspectManagedLauncher(lp).state !== "none") {
                    return { ok: false, message: `${lp} exists again, so ${action.path} was left in place.` };
                  }
                  if (inspectLauncherMeta(dir).state !== "ours") {
                    return { ok: false, message: `${action.path} changed after the plan and is not setup's record, so it was left in place.` };
                  }
                  sweep(launcherMetaFolders(dir, ctx.home));
                  rmSync(action.path, { force: true });
                  return { ok: true, message: "deleted" };
                })
              : { ok: true, message: "already removed" };
            results.push({ action, ...outcome });
            break;
          }
          if (/\.va\.created(\.tmp)?$/.test(action.path)) sweep(recordedDirs(action.path, ctx));
          rmSync(action.path, { force: true });
          results.push({ action, ok: true, message: "deleted" });
          break;
        }
        case "install-launcher": {
          launcherReady = false;
          const target = launcherTarget(ctx.launcher);
          if (!target) throw new Error("Setup could not determine the Node and CLI script paths for the va launcher.");
          const dir = dirname(action.path);
          const open = othersCanChange(action.path);
          if (open) throw new Error(othersMessage(open));
          const preMeta = inspectLauncherMeta(dir);
          if (preMeta.state === "foreign") throw new Error(`${preMeta.path} exists and setup did not create it. Move it, then rerun setup.`);
          if (preMeta.state === "unreadable") throw new Error(`${preMeta.path} could not be read (${preMeta.error}). Fix or move it, then rerun setup.`);
          const base = copyBase(ctx.home, ctx.realHome);
          // Compute new ancestor folders BEFORE creating `dir` so uninstall knows every folder setup created.
          const newFolders = foldersToMake(ctx, dir);
          const copyAncestors = copyFolders(base, ctx.home).filter((d) => dir === d || dir.startsWith(d + sep));
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          let message: string;
          try {
            message = withLauncherLock(dir, () => {
              const st = inspectManagedLauncher(action.path);
              if (st.state === "unreadable") throw new Error(`${st.path} could not be read (${st.error}). Nothing was changed.`);
              if (st.state === "foreign" && !action.force) {
                throw new Error(`After the plan was shown, ${action.path} appeared and setup did not create it. Nothing was changed. Move it, or rerun with --force.`);
              }
              const backup = st.state === "foreign" ? backupPath(action.path) : undefined;
              if (backup && present(backup)) throw new Error(`${backup} holds a copy from an earlier run, so setup cannot keep one there. Nothing was changed. Move it, then rerun.`);
              const folders = [...new Set([...copyAncestors, ...launcherMetaFolders(dir, ctx.home), ...newFolders])];
              const skills = installedSkillPaths(ctx);
              // S39: if another managed skill appeared after planning and needs an unplanned marker update,
              // refuse to switch the launcher so a fresh plan can include it before any old copy is pruned.
              const markerCheck = inspectUnplannedSkillMarkers(ctx, skills, action.path, target, blockedSkillDirs, plannedSkillUpdates);
              if (markerCheck.unplanned.length) {
                throw new Error(
                  `After the plan was shown, another skill appeared at ${markerCheck.unplanned.join(", ")} whose launcher marker was not in the plan. Nothing was changed. Rerun setup.`,
                );
              }
              if (backup) renameSync(action.path, backup);
              try {
                installManagedLauncher(action.path, target.node, target.script, folders, skills);
              } catch (e) {
                if (backup && !present(action.path) && present(backup)) renameSync(backup, action.path);
                throw e;
              }
              if (inspectManagedLauncher(action.path).state !== "ours") {
                throw new Error(`after writing, ${action.path} did not read back as setup's launcher. Check the file, then rerun setup.`);
              }
              const base = backup ? `installed; your file is at ${backup}` : st.state === "ours" ? "updated" : "installed";
              return markerCheck.edited.length
                ? `${base} (left edited skill marker unchanged at ${markerCheck.edited.join(", ")}; rerun with --force to update it)`
                : base;
            });
          } catch (e) {
            removeEmptyDirs(newFolders);
            throw e;
          }
          launcherReady = true;
          results.push({ action, ok: true, message });
          break;
        }
        case "remove-launcher": {
          const dir = dirname(action.path);
          const message = existsSync(dir)
            ? withLauncherLock(dir, () => {
                // Re-check inside lock: if a skill removal failed or a concurrent setup published a skill, keep the launcher.
                const user = launcherUser(ctx);
                if (user) return `kept: ${user} still uses it`;
                sweep(launcherMetaFolders(dir, ctx.home));
                removeManagedLauncher(action.path);
                const backup = backupPath(action.path);
                if (present(backup)) {
                  renameSync(backup, action.path);
                  return `removed, and put back your own file from ${backup}`;
                }
                return "removed";
              })
            : "already removed";
          results.push({ action, ok: true, message });
          break;
        }
        case "restore-launcher": {
          const dir = dirname(action.path);
          const backup = backupPath(action.path);
          const message = existsSync(dir)
            ? withLauncherLock(dir, () => {
                const user = launcherUser(ctx);
                if (user) return `kept: ${user} still uses it`;
                if (present(action.path)) throw new Error(`${action.path} exists again, so your file stays at ${backup}`);
                renameSync(backup, action.path);
                return `put back your own file from ${backup}`;
              })
            : (() => {
                throw new Error(`${backup} no longer exists.`);
              })();
          results.push({ action, ok: true, message });
          break;
        }
        case "install-skill": {
          if (action.markerOnly) {
            const dir = dirname(action.path);
            const lp = managedLauncherPath(ctx.home, ctx.realHome);
            const lpDir = dirname(lp);
            const target = launcherTarget(ctx.launcher);
            if (!target) throw new Error("Setup could not determine the Node and CLI script paths for the va launcher.");
            if (!existsSync(lpDir)) throw new Error(`the va CLI launcher is not ready (${lp} does not exist), so setup did not update ${action.path}.`);
            const msg = withLauncherLock(lpDir, () => {
              const live = managedLauncherLive(ctx);
              if (!live.ok) throw new Error(`the va CLI launcher is not ready (${live.reason}), so setup did not update ${action.path}.`);
              if (live.node !== target.node || live.script !== target.script) {
                throw new Error(`After the plan was shown, ${lp} changed to start a different Verify Anything target. Nothing was changed. Rerun setup.`);
              }
              if (standInEscape(ctx, dir, { followLeaf: false }) || standInEscape(ctx, action.path, { followLeaf: false })) {
                throw new Error(`After the plan was shown, ${action.path} resolved outside the stand-in home. Nothing was changed.`);
              }
              const st = skillState(dir);
              if (st.state !== "ours" || holdsWork(st) || !lstatSync(action.path).isFile()) {
                return `skipped: ${dir} changed after the plan and was left untouched`;
              }
              const parsed: unknown = JSON.parse(readFileSync(action.path, "utf8"));
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as Record<string, unknown>).package !== "verifyanything") {
                return `skipped: ${action.path} changed after the plan and was left untouched`;
              }
              const obj = parsed as Record<string, unknown>;
              if (obj.launcher === lp && obj.node === target.node && obj.script === target.script) {
                return "already up to date";
              }
              atomicWrite(action.path, JSON.stringify({ ...obj, launcher: lp, node: target.node, script: target.script }, null, 2) + "\n");
              return "updated";
            });
            results.push({ action, ok: true, message: msg });
            break;
          }
          const src = bundledSkillDir();
          if (!existsSync(src)) throw new Error(`bundled skill missing at ${src}`);
          // The folders setup makes for the skill go in its marker, so uninstall can remove them. An
          // update keeps the list from the first install, or from a copy a killed run left.
          const stayInside = standInRealHome(ctx);
          const parent = dirname(action.path);
          const legacy = `${action.path}.va.tmp`;
          const stale = staleWorkDirs(action.path, stayInside);
          const folders = [
            ...new Set([
              ...recordedDirs(join(action.path, MARKER), ctx),
              ...[legacy, ...stale].flatMap((d) => recordedDirs(join(d, MARKER), ctx)),
              ...foldersToMake(ctx, parent),
            ]),
          ];
          mkdirSync(parent, { recursive: true });
          // Copies killed runs left: in the old staging folder, or in work folders by name.
          for (const d of stale) rmSync(d, { recursive: true, force: true });
          if (existsSync(legacy) && !stagingIsForeign(action.path)) rmSync(legacy, { recursive: true, force: true });
          // Build the skill in a work folder of this run's own, marker first, then rename it into place.
          // A run killed mid-copy leaves that folder, never a skill folder without a marker that later
          // runs would take for the person's own.
          const tmp = makeWorkDir(action.path, stayInside);
          const lp = managedLauncherPath(ctx.home, ctx.realHome);
          const lpDir = dirname(lp);
          const preLive = managedLauncherLive(ctx);
          const target = launcherTarget(ctx.launcher);
          if (!preLive.ok) {
            rmSync(tmp, { recursive: true, force: true });
            throw new Error(`the va CLI launcher is not ready (${preLive.reason}), so setup did not install the skill.`);
          }
          if (target && (preLive.node !== target.node || preLive.script !== target.script)) {
            rmSync(tmp, { recursive: true, force: true });
            throw new Error(`After the plan was shown, ${lp} changed to start a different Verify Anything target. Nothing was changed. Rerun setup.`);
          }
          const marker = {
            package: "verifyanything",
            version: packageVersion(),
            installedAt: new Date().toISOString(),
            hash: hashDir(src),
            folders,
            launcher: lp,
            ...(target ? { node: target.node, script: target.script } : {}),
          };
          writeFileSync(join(tmp, MARKER), JSON.stringify(marker, null, 2) + "\n");
          cpSync(src, tmp, { recursive: true });
          // Install only what the bundle holds: a file or link that got into the copy some other way stays out.
          if (hashDir(tmp) !== marker.hash) {
            rmSync(tmp, { recursive: true, force: true });
            throw new Error(`the copy of the skill setup built did not match the bundle at ${src}, so setup did not install it. Rerun setup.`);
          }
          // Serialize live-check + metadata record + publication under the launcher lock so a concurrent
          // setup cannot drop a skill record and a concurrent uninstall cannot remove the launcher before publication.
          let backup: string | undefined;
          try {
            if (!existsSync(lpDir)) throw new Error(`the va CLI launcher is not ready (${lp} does not exist), so setup did not install the skill.`);
            withLauncherLock(lpDir, () => {
              const live = managedLauncherLive(ctx);
              if (!live.ok) throw new Error(`the va CLI launcher is not ready (${live.reason}), so setup did not install the skill.`);
              if (target && (live.node !== target.node || live.script !== target.script)) {
                throw new Error(`After the plan was shown, ${lp} changed to start a different Verify Anything target. Nothing was changed. Rerun setup.`);
              }
              const st = skillState(action.path);
              if (!action.force && (st.state === "foreign" || holdsWork(st))) {
                throw new Error(`After the plan was shown, ${action.path} changed. Nothing was changed. Move what you want to keep, or rerun with --force.`);
              }
              backup = holdsWork(st) ? skillBackupPath(action.path) : undefined;
              if (backup && present(backup)) {
                throw new Error(`${backup} holds a copy from an earlier run, so setup cannot keep one there. Nothing was changed. Move it, then rerun.`);
              }
              recordLauncherSkill(lpDir, action.path);
              if (backup) moveEntry(action.path, backup);
              renameIntoPlace(tmp, action.path, stayInside);
            });
          } catch (e) {
            rmSync(tmp, { recursive: true, force: true });
            throw e;
          }
          results.push({ action, ok: true, message: backup ? `installed; your copy is at ${backup}` : "installed" });
          break;
        }
        case "remove-skill": {
          const dest = action.path.replace(/\.va\.tmp$/, "");
          // A work folder sits next to the skills folder: <parent>/skills.verify-anything.va.old-<pid>-<hex>.
          const work = /\.va\.(?:tmp|old)-\d+-[0-9a-f]{8}$/.test(action.path);
          if (work) {
            // A work folder a killed run left: its name says it is setup's, even without the marker.
            sweep(recordedDirs(join(action.path, MARKER), ctx));
            rmSync(action.path, { recursive: true, force: true });
            results.push({ action, ok: true, message: "removed" });
            break;
          }
          if (!present(action.path) || lstatSync(action.path).isSymbolicLink() || !existsSync(join(action.path, MARKER))) throw new Error("not installed by setup; left in place");
          sweep(recordedDirs(join(action.path, MARKER), ctx));
          // Moved aside first, so a kill partway through the delete leaves no files without the marker.
          removeDirAside(action.path, dest, standInRealHome(ctx));
          if (!stagingIsForeign(action.path)) rmSync(`${action.path}.va.tmp`, { recursive: true, force: true });
          // A folder of the person's that setup --force replaced goes back. A copy of setup's skill with
          // their edits stays where it is: it is theirs to keep or delete. An unfinished copy has neither.
          const backup = skillBackupPath(action.path);
          let message = "removed";
          if (action.path.endsWith(".va.tmp")) {
            // Nothing to put back for a staging folder; restore-skill handles a displaced folder.
          } else if (present(backup) && !isEditedCopy(backup)) {
            moveEntry(backup, action.path);
            message = `removed, and put back your own folder from ${backup}`;
          } else if (present(backup)) message = `removed; kept your edited copy at ${backup}. Delete it once you have what you need from it`;
          results.push({ action, ok: true, message });
          break;
        }
        case "install-copy": {
          copyReady = false;
          const c = ctx.launcher.copy!;
          const plan: CopyPlan = planCopy(c.root, c.base);
          const state = copyState(plan);
          if (state === "foreign") throw new Error(`After the plan was shown, ${c.dir} appeared and setup did not make it. Nothing was changed. Move it, then rerun setup.`);
          const escapedCopy = standInEscape(ctx, c.dir);
          if (escapedCopy) throw new Error(escapedCopy);
          const open = othersCanChange(c.dir);
          if (open) throw new Error(othersMessage(open));
          if (state === "current") {
            copyReady = true;
            results.push({ action, ok: true, message: "already up to date" });
            break;
          }
          // Share ancestor folders with the managed launcher too so whichever is removed last cleans up empty parents.
          const launcherAncestors = launcherMetaFolders(launcherDir(ctx.home, ctx.realHome), ctx.home).filter((d) => c.base === d || c.base.startsWith(d + sep));
          // The folders setup makes for its copies, kept from earlier copies, so uninstall can remove them.
          installCopy(plan, [...new Set([...copyFolders(c.base, ctx.home), ...launcherAncestors, ...foldersToMake(ctx, c.base)])]);
          copyReady = true;
          results.push({ action, ok: true, message: state === "stale" ? "replaced" : "installed" });
          break;
        }
        case "restore-copy": {
          const from = movedAside(dirname(action.path)).find((m) => m.to === action.path)?.from;
          const message = from && restoreMovedAside(from, action.path) ? `put back from ${from}` : isCopy(action.path) ? "already in place" : "nothing to put back";
          results.push({ action, ok: true, message });
          break;
        }
        case "remove-copy": {
          // A work folder a killed run left: its name says it is setup's, and the process that made it is gone.
          if (isStaleWork(action.path)) {
            const target = join(dirname(action.path), WORK_TARGET(action.path));
            if (isCopy(action.path) && !existsSync(target) && copyUser(ctx, target)) {
              results.push({ action, ok: true, message: "kept: a config starts the copy it holds" });
              break;
            }
            sweep(copyFolders(dirname(action.path), ctx.home, [action.path]));
            rmSync(action.path, { recursive: true, force: true });
            results.push({ action, ok: true, message: "removed" });
            break;
          }
          // Anything else must still be a copy setup made: a folder that took its place after the plan is the person's.
          if (!isCopy(action.path)) {
            results.push({ action, ok: false, message: `${action.path} changed after the plan and is not a copy setup made, so it was left in place.` });
            break;
          }
          // Decided again now: an entry this run could not change may still start it.
          const user = copyUser(ctx, action.path);
          if (user) {
            results.push({ action, ok: true, message: `kept: ${user}` });
            break;
          }
          sweep(copyFolders(dirname(action.path), ctx.home));
          removeCopy(action.path);
          results.push({ action, ok: true, message: "removed" });
          break;
        }
        case "restore-skill": {
          const backup = skillBackupPath(action.path);
          if (present(action.path)) throw new Error(`${action.path} exists again, so your folder stays at ${backup}`);
          moveEntry(backup, action.path);
          results.push({ action, ok: true, message: `put back your own folder from ${backup}` });
          break;
        }
      }
    } catch (e) {
      results.push({ action, ok: false, message: (e as Error).message });
    }
  }
  removeEmptyDirs([...sweepList, ...pending].filter((d) => ownable(ctx, d)));
  // Every folder this run made is in a record now, and every one it freed is gone if empty.
  rmSync(journalPath(ctx), { force: true });
  rmSync(`${journalPath(ctx)}.tmp`, { force: true });
  return results;
}
