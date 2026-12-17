import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { probe, probeProgram, programFile, realpathNative } from "./exec.js";
import { readFileText } from "./files.js";
import { findTlaJar, inspectTlaJar, probeDocker, probeJava, TLC_JAR_VERSION } from "./formal.js";
import { KANI_INSTALL, ownFolderInstall, pipInstall, QUINT_INSTALL } from "./installs.js";
import { clientStatus, makeContext, resolveHome, skillRoots, type ClientStatus, type SetupContext } from "../setup/clients.js";
import { copyBase, inspectManagedCopy, inspectManagedLauncher, isExecutableFile, isReadableFile, launcherBinPathIssue, managedLauncherPath, othersCanChange, othersMessage } from "../setup/copy.js";

export { findTlaJar };

export interface Probe {
  id: string;
  area: "core" | "e2e" | "determinism" | "property" | "formal" | "skills";
  label: string;
  ok: boolean;
  detail: string;
  remedy?: string;
}

export interface DoctorReport {
  repo?: string;
  probes: Probe[];
  clients: ClientStatus[];
}

/** The home doctor looks in: --home, then VA_HOME, then the real one, as setup does. */
function homeOf(home?: string): string {
  return resolveHome(home).home;
}

/**
 * The folders, relative to the repo, whose node_modules doctor looks in for the repo's own JavaScript
 * tools: the repo's, then tests/e2e, where the skill installs Playwright apart from the product's
 * dependencies.
 */
const TOOL_FOLDERS = ["", "tests/e2e"];

/** The Playwright a check in the repo loads: the package, the folder it is in, and its playwright-core. */
interface RepoPlaywright {
  name: string;
  /** Relative to the repo, with /, such as tests/e2e/node_modules/playwright. */
  path: string;
  core: string;
}

/**
 * The repo's Playwright: @playwright/test, playwright, or playwright-core, in the repo's node_modules or
 * in tests/e2e. Its playwright-core is the package itself, or the one the package finds from the folder
 * it really sits in, as Node finds it, so pnpm's layout works too.
 */
function repoPlaywright(repo: string): RepoPlaywright | undefined {
  for (const folder of TOOL_FOLDERS) {
    // The runner's own first: a repo may also install another playwright-core beside it.
    for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
      const path = [folder, "node_modules", name].filter(Boolean).join("/");
      let real: string;
      try {
        real = realpathNative(join(repo, path));
      } catch {
        continue;
      }
      for (let d = real; ; d = dirname(d)) {
        const core = name === "playwright-core" && d === real ? real : basename(d) === "node_modules" ? undefined : join(d, "node_modules", "playwright-core");
        if (core && existsSync(join(core, "browsers.json"))) return { name, path, core: realpathNative(core) };
        if (dirname(d) === d) break;
      }
    }
  }
  return undefined;
}

/**
 * The command that installs a browser with the repo's own Playwright, run by path with Node. npx in the
 * repo reads its .npmrc, which can choose the code that runs.
 */
function browserInstall(repo: string, pw: RepoPlaywright): string {
  let script = "cli.js";
  try {
    const bin = (JSON.parse(readFileText(join(repo, pw.path, "package.json"), 1024 * 1024)) as { bin?: string | Record<string, string> }).bin;
    const first = typeof bin === "string" ? bin : bin && Object.values(bin)[0];
    if (first) script = first.replace(/^\.\//, "");
  } catch {
    // No readable package.json: Playwright's packages all keep their command in cli.js.
  }
  return `node ${pw.path}/${script} install chromium`;
}

/**
 * How to install a drive tool in tests/e2e, as the skill does: npm installs it in a new temp folder, so no
 * file in the repo can choose the package or run code, and the result is copied into a new tests/e2e.
 * When anything is already at tests/e2e, doctor gives no command: copying into it could replace the
 * repo's files or follow its links.
 */
function e2eInstall(repo: string | undefined, pkg: string): string {
  const folder = repo ? join(repo, "tests", "e2e") : undefined;
  let taken = false;
  try {
    if (folder) taken = Boolean(lstatSync(folder));
  } catch {
    taken = false;
  }
  if (!taken) return `This installs it in a new temp folder, where no file in the repo can choose the package or run code, then copies it into a new tests/e2e: ${ownFolderInstall([pkg])}`;
  return `tests/e2e is already there, and the install copies only into a new folder. If you made it, move your own files out, delete it, and run this, with any other package the folder needs added after ${pkg}: ${ownFolderInstall([pkg])}. If the repo made it, install the way the repo's README or CI does, and only in a repo whose tests you would run`;
}

/**
 * Where Playwright keeps its browsers, as playwright-core works it out: PLAYWRIGHT_BROWSERS_PATH, where
 * 0 means a folder inside playwright-core and a relative path counts from INIT_CWD, which npm sets,
 * or else from where the tests run (the repo); otherwise the cache folder, which on Linux follows XDG_CACHE_HOME. A stand-in home ignores
 * XDG_CACHE_HOME and LOCALAPPDATA.
 */
function playwrightBrowsersDir(home: string, realHome: boolean, core: string | undefined, base: string): string {
  const env = process.env.PLAYWRIGHT_BROWSERS_PATH;
  let dir: string;
  if (env === "0") dir = join(core ?? join(base, "node_modules", "playwright-core"), ".local-browsers");
  else if (env) dir = env;
  else if (process.platform === "darwin") dir = join(home, "Library", "Caches", "ms-playwright");
  else if (process.platform === "win32") dir = join(realHome && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : join(home, "AppData", "Local"), "ms-playwright");
  else dir = join(realHome && process.env.XDG_CACHE_HOME ? process.env.XDG_CACHE_HOME : join(home, ".cache"), "ms-playwright");
  // npm sets INIT_CWD to the folder it ran in, and Playwright reads a relative path from there first.
  return isAbsolute(dir) ? dir : resolve(process.env.INIT_CWD || base, dir);
}

/** The browser folders Playwright installs, by name, or why doctor cannot list them. */
function browserFolders(dir: string): { names: string[] } | { problem: string } {
  try {
    if (!statSync(dir).isDirectory()) return { problem: `${dir} is not a folder` };
    return { names: readdirSync(dir) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { names: [] } : { problem: `cannot read ${dir} (${code})` };
  }
}

/**
 * The folder names that hold each engine at the revision the repo's playwright-core needs, from its
 * browsers.json: <name>-<revision>, with - in the name written as _. Chromium runs from either its full
 * build or its headless shell.
 */
function neededFolders(core: string): { version: string; engines: { engine: string; folders: string[] }[] } | undefined {
  try {
    // Repo files: a link to /dev/zero would never end, so each is read only as a regular file of bounded size.
    const version = (JSON.parse(readFileText(join(core, "package.json"), 1024 * 1024)) as { version?: string }).version ?? "";
    const browsers = (JSON.parse(readFileText(join(core, "browsers.json"), 1024 * 1024)) as { browsers: { name: string; revision: string; revisionOverrides?: Record<string, string> }[] }).browsers;
    const folders = (name: string): string[] => {
      const b = browsers.find((x) => x.name === name);
      if (!b) return [];
      const prefix = name.replace(/-/g, "_");
      return [`${prefix}-${b.revision}`, ...Object.entries(b.revisionOverrides ?? {}).map(([plat, rev]) => `${prefix}_${plat}_special-${rev}`.replace(/-(?=.*-)/g, "_"))];
    };
    return {
      version,
      engines: [
        { engine: "chromium", folders: [...folders("chromium"), ...folders("chromium-headless-shell")] },
        { engine: "firefox", folders: folders("firefox") },
        { engine: "webkit", folders: folders("webkit") },
      ].filter((e) => e.folders.length),
    };
  } catch {
    return undefined;
  }
}

function skillInstalled(name: string, ctx: SetupContext): string | undefined {
  const home = ctx.home;
  // The folders setup installs skills to, which follow $CLAUDE_CONFIG_DIR, $CODEX_HOME, and $GEMINI_CLI_HOME on the real home.
  for (const r of skillRoots(ctx)) if (existsSync(join(r, name, "SKILL.md"))) return join(r, name);
  // Cursor marketplace plugins live in a cache with versioned folders.
  const pluginCache = join(home, ".cursor", "plugins");
  if (existsSync(pluginCache)) {
    const stack = [pluginCache];
    let budget = 400;
    while (stack.length && budget-- > 0) {
      const dir = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const abs = join(dir, e.name);
        if (e.name === name && existsSync(join(abs, "SKILL.md"))) return abs;
        if (!e.name.startsWith(".")) stack.push(abs);
      }
    }
  }
  return undefined;
}

/**
 * The folders whose programs doctor never runs: the repo it checks. A home folder is the person's own,
 * not a repo, even when doctor checks it, as when it runs there with no repo given: its tool folders,
 * such as ~/.local/bin, ~/.cargo/bin, or sdkman's, are where the person installs tools.
 */
function avoidFor(repo: string | undefined): string[] {
  if (!repo) return [];
  return within(homedir(), repo) ? [] : [repo];
}

/** A path with links resolved, or the path itself when it cannot be resolved. */
function realOr(path: string): string {
  try {
    return realpathNative(path);
  } catch {
    return path;
  }
}

/**
 * Whether `path` is `folder` or inside it, by whole folder names (`<repo>/..tools` is inside the repo),
 * as written or with links resolved.
 */
function within(path: string, folder: string): boolean {
  const test = (p: string, f: string): boolean => {
    const rel = relative(f, p);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return test(resolve(path), resolve(folder)) || test(realOr(path), realOr(folder));
}

/** The virtualenvs in the repo, each with the pyvenv.cfg every virtualenv has: the active one, if it is in the repo, then .venv and venv. */
function repoVenvs(repo: string): string[] {
  const active = process.env.VIRTUAL_ENV ? resolve(process.env.VIRTUAL_ENV) : undefined;
  const all = [...(active && active !== resolve(repo) && within(active, repo) ? [active] : []), join(repo, ".venv"), join(repo, "venv")];
  return [...new Set(all)].filter((v) => existsSync(join(v, "pyvenv.cfg")));
}

/**
 * The version of a package installed in a virtualenv, read from its .dist-info metadata, without
 * running the virtualenv's Python: that is a repo file, and .pth files in its site-packages run at startup.
 */
function venvPackageVersion(venv: string, name: string): string | undefined {
  const sites: string[] = [join(venv, "Lib", "site-packages")];
  try {
    for (const d of readdirSync(join(venv, "lib"))) if (/^python\d/.test(d)) sites.push(join(venv, "lib", d, "site-packages"));
  } catch {
    // No lib folder: a Windows virtualenv, or none.
  }
  for (const site of sites) {
    let entries: string[];
    try {
      entries = readdirSync(site);
    } catch {
      continue;
    }
    for (const e of entries) {
      const m = new RegExp(`^${name}-([^-]+)\\.dist-info$`, "i").exec(e);
      if (!m) continue;
      try {
        if (!statSync(join(site, e)).isDirectory()) continue;
        const version = /^Version:\s*(\S+)/m.exec(readFileText(join(site, e, "METADATA"), 16 * 1024 * 1024))?.[1];
        return version ?? m[1];
      } catch {
        return m[1];
      }
    }
  }
  return undefined;
}

/** The Python a person runs in a virtualenv, by full path and quoted when it needs to be, to name in a remedy. */
function venvPython(venv: string): string {
  const windows = existsSync(join(venv, "Scripts")) && !existsSync(join(venv, "bin"));
  const python = windows ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
  if (!/[\s"'$`\\&|;()<>*?!#~]/.test(windows ? python.replace(/\\/g, "") : python)) return python;
  return windows ? `"${python}"` : `'${python.replace(/'/g, "'\\''")}'`;
}

/**
 * The Python a virtualenv is based on, when the virtualenv includes that Python's packages
 * (include-system-site-packages = true in pyvenv.cfg), and it sits outside the repo.
 */
function basePython(venv: string, repo: string): string | undefined {
  let cfg: string;
  try {
    cfg = readFileText(join(venv, "pyvenv.cfg"), 1024 * 1024);
  } catch {
    return undefined;
  }
  if (!/^\s*include-system-site-packages\s*=\s*true\s*$/im.test(cfg)) return undefined;
  const key = (name: string): string | undefined => new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, "m").exec(cfg)?.[1];
  // The Python that made the virtualenv: the one it names, then the one of its version in its home folder.
  const home = key("home");
  const version = /^(\d+)\.(\d+)/.exec(key("version_info") ?? key("version") ?? "");
  const candidates = [key("executable"), ...(home ? [version ? join(home, `python${version[1]}.${version[2]}`) : undefined, join(home, "python3"), join(home, "python"), join(home, "python.exe")] : [])];
  // The file pyvenv.cfg names is the repo's to write: never one in the repo, by any path.
  return candidates.find((p): p is string => p !== undefined && isAbsolute(p) && existsSync(p) && !within(p, repo));
}

/** Whether any folder on PATH inside `repo` holds an executable `va` that could shadow the real CLI. */
function realpathOrDoctor(p: string): string {
  try {
    return realpathNative(p);
  } catch {
    return p;
  }
}

/** Whether any PATH entry (including POSIX empty or relative entries resolved from `repo`) holds an executable `va` inside `avoid`. */
function repoPathVa(repo: string | undefined, avoid: readonly string[], launcherPath: string): string | undefined {
  if (!repo || !avoid.length) return undefined;
  const windows = process.platform === "win32";
  const pathKey = Object.keys(process.env).find((k) => (windows ? k.toUpperCase() === "PATH" : k === "PATH"));
  const raw = pathKey ? process.env[pathKey] : undefined;
  if (raw === undefined || (windows && !raw)) return undefined;
  const pathextKey = windows ? Object.keys(process.env).find((k) => k.toUpperCase() === "PATHEXT") : undefined;
  const exts = windows ? (pathextKey && process.env[pathextKey] ? process.env[pathextKey]! : ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim()).filter(Boolean) : [];
  const names = windows ? exts.map((e) => `va${e.toLowerCase()}`) : ["va"];
  const realLauncher = realpathOrDoctor(launcherPath);
  for (const entry of raw.split(delimiter)) {
    const dir = windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
    if (windows && !dir) continue;
    // On POSIX an empty PATH segment means the command's working directory (the repo root).
    const resolvedDir = dir === "" ? resolve(repo) : isAbsolute(dir) ? resolve(dir) : resolve(repo, dir);
    if (!avoid.some((a) => resolvedDir === resolve(a) || within(resolvedDir, a))) continue;
    for (const name of names) {
      const candidate = windows ? win32.join(resolvedDir, name) : join(resolvedDir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        if (realpathOrDoctor(candidate) === realLauncher) continue;
        return candidate;
      } catch {
        // Not present or not executable.
      }
    }
  }
  return undefined;
}

/**
 * Which tools each lane needs and whether they are installed. It only looks: no program from the repo
 * runs, and no tool reads the repo's config. Probes run from an empty folder of their own, with the
 * repo's folders and node_modules taken off PATH (see probe in exec.ts). Kani is found by its cargo-kani
 * program, since `cargo kani` would read the repo's .cargo/config.toml, where an alias can run its code.
 */
export function runDoctor(repoInput?: string, opts: { home?: string } = {}): DoctorReport {
  const repo = repoInput ? resolve(repoInput) : undefined;
  const avoid = avoidFor(repo);
  const home = homeOf(opts.home);
  const ctx = makeContext({ home });
  const probes: Probe[] = [];
  const add = (p: Probe): void => {
    probes.push(p);
  };

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 20 || (major === 20 && minor >= 12);
  add({ id: "node", area: "core", label: "Node.js 20.12+", ok: nodeOk, detail: `Node ${process.versions.node}`, remedy: nodeOk ? undefined : "Install Node.js 20.12 or newer." });
  const git = probe("git", ["--version"], { avoid });
  add({ id: "git", area: "core", label: "git", ok: git.ok, detail: git.ok ? git.output : "not found", remedy: git.ok ? undefined : "Install git. Fail-first runs, affected checks, and drift need it." });

  // va CLI / managed launcher
  const launcherPath = managedLauncherPath(home, ctx.realHome);
  const managed = inspectManagedLauncher(launcherPath);
  const pathVa = ctx.realHome ? programFile("va", avoid) : undefined;
  const repoVa = repoPathVa(repo, avoid, launcherPath);
  if (managed.state === "ours") {
    const missingNode = !existsSync(managed.node);
    const badNode = !missingNode && !isExecutableFile(managed.node);
    const missingScript = !existsSync(managed.script);
    const badScript = !missingScript && !isReadableFile(managed.script);
    const copyDir = dirname(dirname(managed.script));
    let copyDirPresent = false;
    try {
      lstatSync(copyDir);
      copyDirPresent = true;
    } catch {
      copyDirPresent = false;
    }
    const copyCheck = copyDirPresent ? inspectManagedCopy(copyDir, copyBase(home, ctx.realHome)) : { managed: false as const };
    const copyStructuralIssue = copyCheck.managed && !copyCheck.ok && (copyCheck.kind === "symlink" || copyCheck.kind === "open" || copyCheck.kind === "missing-marker");
    const open = othersCanChange(launcherPath);
    const pathIssue = launcherBinPathIssue(dirname(launcherPath));
    if (missingNode) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath}, but ${managed.node} no longer exists`,
        remedy: "From your home folder, run npx verifyanything@latest setup to repair the va launcher.",
      });
    } else if (badNode) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath}, but ${managed.node} is not executable`,
        remedy: "From your home folder, run npx verifyanything@latest setup to repair the va launcher.",
      });
    } else if (copyStructuralIssue) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail:
          copyCheck.kind === "open"
            ? `${launcherPath} (${copyCheck.openPath} can be changed by other users)`
            : copyCheck.kind === "symlink"
              ? `${launcherPath}, but ${copyDir} is a symbolic link`
              : `${launcherPath}, but ${copyDir} is missing its setup marker`,
        remedy:
          copyCheck.kind === "open"
            ? copyCheck.reason
            : `Move ${copyDir} aside, then from your home folder run npx verifyanything@latest setup to reinstall.`,
      });
    } else if (missingScript) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath}, but ${managed.script} no longer exists`,
        remedy: "From your home folder, run npx verifyanything@latest setup to repair the va launcher.",
      });
    } else if (badScript) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath}, but ${managed.script} is not readable`,
        remedy: "From your home folder, run npx verifyanything@latest setup to repair the va launcher.",
      });
    } else if (copyCheck.managed && !copyCheck.ok) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath}, but the copy it starts at ${copyDir} has changed`,
        remedy: "Files in the copy were deleted or changed after setup made it. From your home folder, run npx verifyanything@latest setup so setup replaces the copy.",
      });
    } else if (open) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath} (${open} can be changed by other users)`,
        remedy: othersMessage(open),
      });
    } else if (!managed.executable) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath} is not executable`,
        remedy: "From your home folder, run npx verifyanything@latest setup to repair the va launcher.",
      });
    } else if (pathIssue) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath} (${pathIssue})`,
        remedy: "Invoke the launcher by full path, or set XDG_DATA_HOME / LOCALAPPDATA to a folder without the PATH delimiter and run npx verifyanything@latest setup from your home folder.",
      });
    } else if (repoVa) {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: false,
        detail: `${launcherPath}, but PATH also resolves va inside this repo (${repoVa})`,
        remedy: "Remove repo folders from PATH or invoke the managed launcher by full path.",
      });
    } else {
      add({
        id: "cli",
        area: "core",
        label: "va CLI",
        ok: true,
        detail: pathVa && pathVa !== launcherPath ? `${launcherPath} (also on PATH: ${pathVa})` : launcherPath,
      });
    }
  } else if (managed.state === "foreign") {
    add({
      id: "cli",
      area: "core",
      label: "va CLI",
      ok: false,
      detail: `${launcherPath} (not created by setup)`,
      remedy: `Move ${launcherPath}, or from your home folder run npx verifyanything@latest setup --force to replace it.`,
    });
  } else if (managed.state === "unreadable") {
    add({
      id: "cli",
      area: "core",
      label: "va CLI",
      ok: false,
      detail: `${launcherPath} could not be read (${managed.error})`,
      remedy: `Fix or move ${launcherPath}, then from your home folder run npx verifyanything@latest setup.`,
    });
  } else if (repoVa) {
    add({
      id: "cli",
      area: "core",
      label: "va CLI",
      ok: false,
      detail: `PATH resolves va inside this repo (${repoVa})`,
      remedy: "Do not run va from inside an untrusted repo. From your home folder, run npx verifyanything@latest setup to install the managed launcher.",
    });
  } else if (pathVa) {
    add({ id: "cli", area: "core", label: "va CLI", ok: true, detail: pathVa });
  } else {
    add({
      id: "cli",
      area: "core",
      label: "va CLI",
      ok: false,
      detail: "not installed",
      remedy: "From your home folder, run npx verifyanything@latest setup to install the skill and va launcher.",
    });
  }

  // e2e
  const localBin = (bin: string): string | undefined => {
    if (!repo) return undefined;
    for (const folder of TOOL_FOLDERS) {
      const p = join(repo, folder, "node_modules", ".bin", bin);
      if (existsSync(p)) return p;
    }
    return undefined;
  };
  // playwright-core alone drives a browser too.
  const pw = repo ? repoPlaywright(repo) : undefined;
  const core = pw?.core;
  const pwBin = pw ? undefined : localBin("playwright");
  add({
    id: "playwright",
    area: "e2e",
    label: "Playwright in this repo",
    ok: Boolean(pw ?? pwBin),
    detail: pw ? join(repo!, pw.path) : (pwBin ?? (repo ? "not installed in node_modules or tests/e2e/node_modules" : "no repo given")),
    remedy: pw || pwBin ? undefined : `For a web app, install Playwright in its own folder. ${e2eInstall(repo, "playwright")}`,
  });
  const install = pw ? browserInstall(repo!, pw) : "Install Playwright first, then: node tests/e2e/node_modules/playwright/cli.js install chromium";
  const browsersDir = playwrightBrowsersDir(home, ctx.realHome, core, repo ?? process.cwd());
  const listed = browserFolders(browsersDir);
  const needed = core ? neededFolders(core) : undefined;
  if ("problem" in listed) {
    add({ id: "playwright-browsers", area: "e2e", label: "Playwright browsers", ok: false, detail: listed.problem, remedy: "Point PLAYWRIGHT_BROWSERS_PATH at a folder, or unset it, then install the browsers: " + install });
  } else if (needed) {
    // A browser counts once Playwright finished installing it, at the revision this repo's Playwright needs.
    const done = (f: string): boolean => listed.names.includes(f) && existsSync(join(browsersDir, f, "INSTALLATION_COMPLETE"));
    const ready = needed.engines.flatMap((e) => e.folders.filter(done));
    const present = listed.names.filter((d) => /^(chromium|firefox|webkit)/.test(d));
    const wanted = needed.engines.map((e) => e.folders[0]!).join(", ");
    add({
      id: "playwright-browsers",
      area: "e2e",
      label: "Playwright browsers",
      ok: ready.length > 0,
      detail: ready.length
        ? `${ready.join(", ")} in ${browsersDir}`
        : `this repo's Playwright ${needed.version} needs one of ${wanted}; ${browsersDir} has ${present.length ? present.map((d) => (done(d) ? d : `${d} (unfinished)`)).join(", ") : "none"}`,
      remedy: ready.length ? undefined : install,
    });
  } else {
    const browsers = listed.names.filter((d) => /^(chromium|firefox|webkit)/.test(d));
    add({
      id: "playwright-browsers",
      area: "e2e",
      label: "Playwright browsers",
      ok: browsers.length > 0,
      detail: browsers.length ? browsers.join(", ") : `none in ${browsersDir}`,
      remedy: browsers.length ? undefined : install,
    });
  }
  const e2eBin = localBin("e2e");
  add({
    id: "e2e",
    area: "e2e",
    label: "e2e (TesterArmy) in this repo",
    ok: Boolean(e2eBin),
    detail: e2eBin ?? "not installed",
    remedy: e2eBin ? undefined : `Optional for web and mobile apps. ${e2eInstall(repo, "e2e")}. Then run tests/e2e/node_modules/.bin/e2e init`,
  });
  const ffmpeg = programFile("ffmpeg", avoid);
  add({ id: "ffmpeg", area: "e2e", label: "ffmpeg (turn recordings into GIFs)", ok: Boolean(ffmpeg), detail: ffmpeg ?? "not found", remedy: ffmpeg ? undefined : "Optional: install ffmpeg to convert video evidence to GIFs for PRs." });

  // formal
  const java = probeJava(avoid);
  const javaOk = java !== undefined && java.major >= 11;
  const docker = probeDocker(avoid);
  add({
    id: "java",
    area: "formal",
    label: "Java 11+ (runs the TLA+ model checker)",
    ok: javaOk,
    detail: java?.line ?? "not found",
    remedy: javaOk
      ? undefined
      : docker.ok
        ? "Optional while Docker is running: `va formal` runs TLC in Docker. Install a JDK 11 or newer (for example Temurin) for faster local runs."
        : java
          ? "TLC needs Java 11 or newer (or Docker). Install a newer JDK (for example Temurin) and put it first on PATH."
          : "Install a JDK 11 or newer (for example Temurin), or start Docker, to run TLC via `va formal`.",
  });
  add({
    id: "docker",
    area: "formal",
    label: "Docker (fallback TLC runner)",
    ok: docker.ok,
    detail: docker.detail,
    remedy: docker.ok || javaOk ? undefined : "Optional fallback when Java 11+ is not installed: start Docker so `va formal` can run TLC in a container.",
  });
  const jar = inspectTlaJar(home, { includeSystem: ctx.realHome });
  add({
    id: "tla2tools",
    area: "formal",
    label: "tla2tools.jar (TLC)",
    ok: Boolean(jar?.verified),
    detail: jar?.missing ? `${jar.path} (not found)` : jar ? jar.path : "not found (downloaded automatically by `va formal`)",
    remedy: jar?.verified
      ? undefined
      : jar?.fromEnv && jar.missing
        ? "VA_TLA2TOOLS_JAR / TLA2TOOLS_JAR points to a missing file. Fix the path or unset it so `va formal` can run."
        : jar
          ? `File does not match pinned TLC v${TLC_JAR_VERSION} SHA-256. Run \`va formal <specs>\` to download v${TLC_JAR_VERSION}, or set VA_TLA2TOOLS_JAR to use this file.`
          : "Run `va formal <specs>` to download pinned tla2tools.jar automatically (SHA-256 verified), or set VA_TLA2TOOLS_JAR.",
  });
  const lake = programFile("lake", avoid) ?? programFile("lean", avoid);
  add({ id: "lean", area: "formal", label: "Lean 4", ok: Boolean(lake), detail: lake ?? "not found", remedy: lake ? undefined : "Optional: curl https://elan.lean-lang.org/elan-init.sh -sSf | sh" });
  const quint = programFile("quint", avoid);
  add({ id: "quint", area: "formal", label: "Quint", ok: Boolean(quint), detail: quint ?? "not found", remedy: quint ? undefined : `Optional. From your home folder, so no repo's .npmrc picks the package: ${QUINT_INSTALL}` });
  if (repo && existsSync(join(repo, "Cargo.toml"))) {
    const kani = probeProgram("cargo-kani", avoid);
    add({ id: "kani", area: "formal", label: "Kani (Rust)", ok: Boolean(kani), detail: kani ?? "not installed", remedy: kani ? undefined : `From your home folder, so no .cargo/config.toml in the repo runs in place of Kani: ${KANI_INSTALL}` });
  }

  // property
  if (repo && (existsSync(join(repo, "pyproject.toml")) || existsSync(join(repo, "requirements.txt")) || existsSync(join(repo, "setup.py")))) {
    // The repo's tests run in its virtualenv when it has one. Doctor reads that virtualenv's metadata and
    // never runs its Python. Without one, it asks the Python on PATH, outside the repo. The installed
    // package's metadata gives its version without importing it, so none of its code runs either.
    const venv = repoVenvs(repo)[0];
    if (venv) {
      const version = venvPackageVersion(venv, "hypothesis");
      // A virtualenv that includes its base Python's packages can import Hypothesis from there. That Python
      // is outside the repo; -I keeps it to its own packages, as the virtualenv sees them.
      const base = version ? undefined : basePython(venv, repo);
      const inherited = base ? probe(base, ["-I", "-c", "import importlib.metadata as m; print(m.version('hypothesis'))"], { avoid }) : undefined;
      const ok = Boolean(version) || Boolean(inherited?.ok);
      add({
        id: "hypothesis",
        area: "property",
        label: "Hypothesis (Python)",
        ok,
        detail: version
          ? `hypothesis ${version} in ${venv} (read from its metadata; doctor does not run the repo's Python)`
          : inherited?.ok
            ? `hypothesis ${inherited.output} from ${base}, whose packages ${venv} includes`
            : `not installed in ${venv}`,
        // That command runs the virtualenv's Python, a repo file: say so, since an agent may follow it as written.
        remedy: ok ? undefined : `If you or your tools made ${venv}: ${venvPython(venv)} -m pip install hypothesis`,
      });
    } else {
      const hyp = probe("python3", ["-E", "-c", "import importlib.metadata as m; print(m.version('hypothesis'))"], { avoid });
      add({ id: "hypothesis", area: "property", label: "Hypothesis (Python)", ok: hyp.ok, detail: hyp.ok ? `hypothesis ${hyp.output}` : "not installed", remedy: hyp.ok ? undefined : pipInstall("hypothesis") });
    }
  }
  if (repo && existsSync(join(repo, "package.json"))) {
    const fc = existsSync(join(repo, "node_modules", "fast-check"));
    add({ id: "fast-check", area: "property", label: "fast-check (JS/TS)", ok: fc, detail: fc ? "installed" : "not installed", remedy: fc ? undefined : "fast-check joins the repo's dev dependencies, so npm installs it with the repo's .npmrc and package files, as when you install them to run its tests. Do that only in a repo whose tests you would run: npm i -D fast-check" });
  }

  // skills
  for (const [name, source] of [
    ["create-verification-skill", "pstack or e2e"],
    ["create-formal-verification-skill", "pstack"],
    ["statechart", "pstack"],
    ["maintain-verification-skill", "pstack"],
  ] as const) {
    const at = skillInstalled(name, ctx);
    add({
      id: `skill-${name}`,
      area: "skills",
      label: `/${name} (${source})`,
      ok: Boolean(at),
      detail: at ?? "not installed",
      remedy: at ? undefined : "Optional. The verify-anything skill carries the same method; install pstack (Cursor marketplace or a port such as michael-denyer/pstack-claude) to use the original.",
    });
  }

  const clients = clientStatus(ctx, { checkCopies: true });
  return { repo, probes, clients };
}
