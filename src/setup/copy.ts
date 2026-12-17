import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

// Setup registers a copy of this package that it keeps in a per-user folder, and starts it with Node by
// full path. An agent starts its MCP server from the repo it has open. npx run there reads that repo's
// .npmrc, which can name the registry, and so the code, that runs as the server. A copy setup made needs
// no npx, no network, and no project config when the server starts, and nothing in a repo can change it.
// A project's node_modules, npx's cache, or bunx's folder in /tmp also go away; the copy stays until
// uninstall removes it, once no agent's config runs it.

/** The file setup writes last into a copy it made. A folder without it is not setup's. */
export const COPY_MARKER = ".verifyanything-copy.json";

/** The folder setup keeps its copies in: the per-user data folder of each platform. */
export function copyBase(home: string, realHome: boolean, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  // A stand-in home ignores the variables, so a test never writes into the real data folder.
  if (platform === "win32") {
    const local = realHome && env.LOCALAPPDATA && win32.isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : win32.join(home, "AppData", "Local");
    return win32.join(local, "verifyanything");
  }
  if (platform === "darwin") return posix.join(home, "Library", "Application Support", "verifyanything");
  const data = realHome && env.XDG_DATA_HOME && posix.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : posix.join(home, ".local", "share");
  return posix.join(data, "verifyanything");
}

export interface CopyPlan {
  /** The package folder the copy is made from. */
  source: string;
  version: string;
  /** Where the copy goes: <base>/<version>. */
  dir: string;
  base: string;
  /** Hash of every file the copy holds, by path. */
  hash: string;
  /** Each package to copy, and where it goes inside the copy. The package itself goes to "". */
  packages: { src: string; dest: string; files?: string[] }[];
  /** Why setup cannot make the copy, such as a dependency it cannot find. */
  problem?: string;
}

interface Manifest {
  name?: string;
  version?: string;
  files?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function manifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
}

function realpathNative(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return realpathSync(p);
  }
}

/** The folder Node loads package `name` from for code in `from`: node_modules/<name> in `from` or the nearest folder above it. */
function findPackage(from: string, name: string): string | undefined {
  for (let d = from; ; d = dirname(d)) {
    if (basename(d) !== "node_modules") {
      const p = join(d, "node_modules", name);
      if (existsSync(join(p, "package.json"))) return realpathNative(p);
    }
    if (dirname(d) === d) return undefined;
  }
}

/** Where Node finds `name` for a package at `dest` in the copy, among the places already taken. */
function placedFor(placed: Map<string, string>, dest: string, name: string): string | undefined {
  for (let d = dest; ; d = dirname(d)) {
    if (d === ".") d = "";
    if (basename(d) !== "node_modules") {
      const p = join(d, "node_modules", name);
      if (placed.has(p)) return p;
    }
    if (d === "") return undefined;
  }
}

/**
 * The package at `root` and every package it loads, each placed in the copy so Node finds the same
 * version from it as from the original: at the top of node_modules when that name is free there, and
 * under the package that needs it when another version holds the name. Dependencies are found the way
 * Node finds them, from the folder each package really sits in, so npm, pnpm, bun, and a project's
 * node_modules all work. An optional or peer dependency that is not installed is left out, as Node
 * would not find it either.
 */
function packageTree(root: string): { packages: CopyPlan["packages"]; problem?: string } {
  const top = realpathNative(root);
  const placed = new Map<string, string>();
  const packages: CopyPlan["packages"] = [{ src: top, dest: "" }];
  const queue: { src: string; dest: string; depth: number }[] = [{ src: top, dest: "", depth: 0 }];
  while (queue.length) {
    const { src, dest, depth } = queue.shift()!;
    const m = manifest(src);
    const required = new Set(Object.keys(m.dependencies ?? {}));
    const names = [...new Set([...required, ...Object.keys(m.optionalDependencies ?? {}), ...Object.keys(m.peerDependencies ?? {})])].sort();
    for (const name of names) {
      const target = findPackage(src, name);
      if (!target) {
        if (!required.has(name) || m.optionalDependencies?.[name] !== undefined) continue;
        return { packages: [], problem: `${m.name ?? src} needs ${name}, and setup could not find it installed next to ${src}.` };
      }
      const seen = placedFor(placed, dest, name);
      if (seen !== undefined && placed.get(seen) === target) continue;
      const at = seen === undefined ? join("node_modules", name) : join(dest, "node_modules", name);
      if (placed.has(at) || depth > 40) return { packages: [], problem: `setup could not lay out the packages ${m.name ?? src} needs.` };
      placed.set(at, target);
      packages.push({ src: target, dest: at });
      queue.push({ src: target, dest: at, depth: depth + 1 });
    }
  }
  // The package itself: the files it publishes, which in a checkout leaves out the sources and tests.
  const files = manifest(top).files;
  if (Array.isArray(files)) packages[0]!.files = ["package.json", ...files.filter((f): f is string => typeof f === "string" && !f.includes("*") && !isAbsolute(f) && !f.startsWith(".."))];
  return { packages };
}

/** Every file of one package, relative to it: its own node_modules and .git left out, links followed. */
function packageFiles(src: string, files?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (abs: string, rel: string): void => {
    let st;
    try {
      st = statSync(abs);
    } catch {
      return; // A link that points nowhere.
    }
    if (st.isDirectory()) {
      const real = realpathNative(abs);
      if (seen.has(real)) return;
      seen.add(real);
      for (const name of readdirSync(abs).sort()) {
        if (rel === "" && (name === "node_modules" || name === ".git")) continue;
        walk(join(abs, name), rel ? join(rel, name) : name);
      }
    } else if (st.isFile()) out.push(rel);
  };
  if (files) for (const f of files) walk(join(src, f), f);
  else walk(src, "");
  return [...new Set(out)].sort();
}

const sourceCache = new Map<string, Omit<CopyPlan, "dir" | "base">>();

/** What a copy of the package at `root` holds, and its hash. Kept for the life of the process. */
function sourceOf(root: string): Omit<CopyPlan, "dir" | "base"> {
  const known = sourceCache.get(root);
  if (known) return known;
  let version = "0.0.0";
  let result: Omit<CopyPlan, "dir" | "base">;
  try {
    version = manifest(root).version ?? version;
    const tree = packageTree(root);
    if (tree.problem) {
      result = { source: root, version, hash: "", packages: [], problem: tree.problem };
    } else {
      const all: [string, string][] = [];
      for (const p of tree.packages) {
        p.files = packageFiles(p.src, p.files);
        for (const f of p.files) all.push([join(p.dest, f).split(sep).join("/"), join(p.src, f)]);
      }
      result = { source: root, version, hash: hashFiles(all), packages: tree.packages };
    }
  } catch (e) {
    result = { source: root, version, hash: "", packages: [], problem: `setup could not read the package at ${root}: ${(e as Error).message}` };
  }
  sourceCache.set(root, result);
  return result;
}

/** The copy of the package at `root` that setup keeps in `base`. */
export function planCopy(root: string, base: string): CopyPlan {
  const src = sourceOf(root);
  return { ...src, base, dir: join(base, src.version) };
}

/** The hash of files by their paths in the copy, with "/" between folders, in one sorted order. */
function hashFiles(files: [string, string][]): string {
  const h = createHash("sha256");
  for (const [rel, abs] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) h.update(rel).update("\0").update(readFileSync(abs)).update("\0");
  return h.digest("hex");
}

/**
 * The hash of what a copy setup made holds now, the marker left out, or undefined when it cannot be
 * read. Setup copies only plain files, so a link or anything else in it means the copy changed.
 */
function hashCopy(dir: string): string | undefined {
  try {
    const all: [string, string][] = [];
    const walk = (abs: string, rel: string): void => {
      for (const name of readdirSync(abs)) {
        if (rel === "" && name === COPY_MARKER) continue;
        const a = join(abs, name);
        const r = rel ? `${rel}/${name}` : name;
        const st = lstatSync(a);
        if (st.isDirectory()) walk(a, r);
        else if (st.isFile()) all.push([r, a]);
        else throw new Error(`${a} is not a plain file`);
      }
    };
    walk(dir, "");
    return hashFiles(all);
  } catch {
    return undefined;
  }
}

/** Whether the copy the plan names is there and holds what the plan would copy. */
export function copyState(plan: CopyPlan): "none" | "current" | "stale" | "foreign" {
  return stateOf(plan.dir, plan.hash);
}

function stateOf(dir: string, hash?: string): "none" | "current" | "stale" | "foreign" {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return "none";
  }
  if (!st.isDirectory() || !isCopy(dir)) return "foreign";
  return hash !== undefined && recordedCopyHash(dir) === hash && hashCopy(dir) === hash ? "current" : "stale";
}

/**
 * The first folder on the way to `dir` that another user can change: one that someone other than this
 * user or root owns, or that others may write to without the sticky bit /tmp has. Another user could
 * then swap the script the agents start. So does a link on the way that another user owns: its owner
 * can point it elsewhere later. A group-writable folder counts unless its group is this user's
 * alone, as with the private group Ubuntu gives each user (with umask 002, its folders are
 * group-writable). Folders that do not exist yet do not count: setup makes them
 * for this user alone. Windows uses ACLs instead, which this does not read.
 */
export function othersCanChange(
  dir: string,
  io: { lstat: typeof lstatSync; stat: typeof statSync; exists: (p: string) => boolean; realpath: (p: string) => string; uid?: number } = { lstat: lstatSync, stat: statSync, exists: existsSync, realpath: realpathSync },
): string | undefined {
  if (io.uid === undefined && (process.platform === "win32" || typeof process.getuid !== "function")) return undefined;
  const uid = io.uid ?? process.getuid!();
  const dirOf = dir.startsWith("/") ? posix.dirname : dirname;
  let existing = dir;
  while (!io.exists(existing) && dirOf(existing) !== existing) existing = dirOf(existing);
  const folders = new Set<string>();
  // Both the path as written and the folders its links lead to.
  for (let p = existing; ; p = dirOf(p)) {
    folders.add(p);
    if (dirOf(p) === p) break;
  }
  try {
    for (let p = io.realpath(existing); ; p = dirOf(p)) {
      folders.add(p);
      if (dirOf(p) === p) break;
    }
  } catch {
    // A link that leads nowhere: the folders as written are all there is to check.
  }
  for (const p of [...folders].sort((a, b) => b.length - a.length)) {
    // A link on the way is its owner's to point anywhere, whatever it points at now.
    try {
      const link = io.lstat(p);
      if (link.isSymbolicLink() && link.uid !== uid && link.uid !== 0) return p;
    } catch {
      continue;
    }
    let st;
    try {
      st = io.stat(p);
    } catch {
      continue;
    }
    const sticky = (st.mode & 0o1000) !== 0;
    if (st.uid !== uid && st.uid !== 0) return p;
    if (!sticky && ((st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && groupHasOthers(st.gid)))) return p;
  }
  return undefined;
}

/**
 * Whether anyone but this user may belong to group `gid`: a member listed in the group file, or another
 * account whose primary group it is. A group these files do not list, as from LDAP, may have anyone in it.
 */
export function groupHasOthers(gid: number, who: { uid: number; user: string } = { uid: process.getuid?.() ?? -1, user: userInfo().username }, files: { group?: string; passwd?: string } = {}): boolean {
  try {
    const group = (files.group ?? readFileSync("/etc/group", "utf8")).split("\n").map((l) => l.split(":")).find((f) => f.length >= 3 && Number(f[2]) === gid);
    if (!group) return true;
    if ((group[3] ?? "").split(",").some((m) => m.trim() && m.trim() !== who.user)) return true;
    const passwd = (files.passwd ?? readFileSync("/etc/passwd", "utf8")).split("\n").map((l) => l.split(":"));
    return passwd.some((f) => f.length >= 4 && Number(f[3]) === gid && Number(f[2]) !== who.uid);
  } catch {
    return true;
  }
}

function isDirectChildOf(dir: string, base: string, platform: NodeJS.Platform): boolean {
  const windows = platform === "win32";
  const stripPrefix = (p: string): string => (windows ? p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^(?:\\\\\?\\|\\\?\?\\)/, "") : p);
  const norm = (p: string): string => {
    const stripped = stripPrefix(p);
    const collapsed = windows ? win32.normalize(stripped).replace(/\\/g, "/").toLowerCase() : resolve(stripped);
    return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  };
  const b = norm(base);
  const d = norm(dir);
  if (d === b || !d.startsWith(b === "/" ? "/" : `${b}/`)) return false;
  const tail = d.slice(b === "/" ? 1 : b.length + 1);
  return tail.length > 0 && !tail.includes("/") && tail.toLowerCase() !== "bin";
}

/**
 * Whether `dir` is a direct version child inside `base` (e.g. `<copyBase>/0.1.0`), even if its
 * `.verifyanything-copy.json` marker was deleted or its version-directory leaf was replaced by a symlink.
 */
export function isManagedCopyDir(dir: string, base: string, platform: NodeJS.Platform = process.platform): boolean {
  if (isDirectChildOf(dir, base, platform)) return true;
  const realBase = realpathOrCopy(base);
  const realParent = realpathOrCopy(dirname(dir));
  const withRealParent = realParent === dirname(dir) ? dir : join(realParent, basename(dir));
  if (isDirectChildOf(withRealParent, realBase, platform)) return true;
  return isDirectChildOf(realpathOrCopy(dir), realBase, platform);
}

export type ManagedCopyProblem = "symlink" | "open" | "missing-marker" | "changed";

export type ManagedCopyCheck =
  | { managed: false }
  | { managed: true; ok: true }
  | { managed: true; ok: false; kind: ManagedCopyProblem; openPath?: string; reason: string };

/**
 * Shared integrity and permission check for a managed copy directory. Any folder inside `base`
 * (or carrying `.verifyanything-copy.json`) is treated as a managed copy and must not be a symlink,
 * must have safe permissions on the copy directory, its ancestors, and `dist/cli.js`, and must have
 * a valid marker hash with unchanged files.
 */
export function inspectManagedCopy(dir: string, base: string, platform: NodeJS.Platform = process.platform): ManagedCopyCheck {
  const managed = isCopy(dir) || isManagedCopyDir(dir, base, platform);
  if (!managed) return { managed: false };
  try {
    if (lstatSync(dir).isSymbolicLink()) {
      return {
        managed: true,
        ok: false,
        kind: "symlink",
        reason: `${dir} is a symbolic link rather than a copy setup made`,
      };
    }
  } catch {
    // Missing or unreadable directory falls through to missing-marker below.
  }
  const cliScript = join(dir, "dist", "cli.js");
  const openPath = othersCanChange(dir) ?? (existsSync(cliScript) ? othersCanChange(cliScript) : undefined);
  if (openPath) return { managed: true, ok: false, kind: "open", openPath, reason: othersMessage(openPath) };
  if (!isCopy(dir)) {
    return {
      managed: true,
      ok: false,
      kind: "missing-marker",
      reason: `the copy at ${dir} is missing its setup marker (${COPY_MARKER})`,
    };
  }
  if (!copyHasValidHash(dir) || copyChanged(dir)) {
    return {
      managed: true,
      ok: false,
      kind: "changed",
      reason: `the copy at ${dir} has changed since setup installed it`,
    };
  }
  return { managed: true, ok: true };
}

/** Whether `dir` is a copy setup made: a real folder, not a link, with setup's marker in it. */
export function isCopy(dir: string): boolean {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const m = JSON.parse(readFileSync(join(dir, COPY_MARKER), "utf8")) as { package?: unknown };
    return m.package === "verifyanything";
  } catch {
    return false;
  }
}

function recordedCopyHash(dir: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, COPY_MARKER), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const hash = (parsed as { hash?: unknown }).hash;
    return typeof hash === "string" && hash !== "" ? hash : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the copy's marker records a non-empty hash string so integrity can be verified. */
export function copyHasValidHash(dir: string): boolean {
  return isCopy(dir) && recordedCopyHash(dir) !== undefined;
}

/**
 * Whether the copy setup made at `dir` no longer holds what its marker says setup copied: a file deleted,
 * added, or changed, such as by a cleaner that deletes node_modules folders. The server may not start.
 */
export function copyChanged(dir: string): boolean {
  if (!isCopy(dir)) return false;
  try {
    const hash = (JSON.parse(readFileSync(join(dir, COPY_MARKER), "utf8")) as { hash?: unknown }).hash;
    return typeof hash === "string" && hash !== "" && hashCopy(dir) !== hash;
  } catch {
    return false;
  }
}

/** The copies setup made in `base`, by full path. Unfinished work folders are not among them. */
export function copiesIn(base: string): string[] {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  return names.filter((n) => !n.startsWith(".")).map((n) => join(base, n)).filter(isCopy).sort();
}

/**
 * The config files setup registered the copy at `dir` in, from its marker. A config under another
 * CLAUDE_CONFIG_DIR or CODEX_HOME than the one a later run sees still starts the copy.
 */
export function copyConfigs(dir: string): string[] {
  try {
    const configs = (JSON.parse(readFileSync(join(dir, COPY_MARKER), "utf8")) as { configs?: unknown }).configs;
    return Array.isArray(configs) ? configs.filter((c): c is string => typeof c === "string" && isAbsolute(c)) : [];
  } catch {
    return [];
  }
}

/**
 * Adds `config` to the configs the copy's marker lists. The new marker is written to a work file in the
 * copy's folder, named as a killed run's work is, then renamed over the old one.
 */
export function recordConfig(dir: string, config: string): void {
  if (!isCopy(dir) || copyConfigs(dir).includes(config)) return;
  const marker = join(dir, COPY_MARKER);
  const record = JSON.parse(readFileSync(marker, "utf8")) as Record<string, unknown>;
  record.configs = [...copyConfigs(dir), config];
  const tmp = join(dirname(dir), `.${basename(dir)}.va.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, marker);
}

/** The folders setup made for its copies, from their markers, limited to `home`: of every copy in `base`, or of `dirs`. */
export function copyFolders(base: string, home: string, dirs: string[] = copiesIn(base)): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    try {
      const folders = (JSON.parse(readFileSync(join(dir, COPY_MARKER), "utf8")) as { folders?: unknown }).folders;
      if (Array.isArray(folders)) out.push(...folders.filter((f): f is string => typeof f === "string" && within(home, f)));
    } catch {
      // A marker setup cannot read lists nothing.
    }
  }
  return [...new Set(out)];
}

function within(home: string, path: string): boolean {
  const rel = relative(home, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const WORK = /^\.(.+)\.va\.(tmp|old)-(\d+)-[0-9a-f]{8}$/;

/** Whether `path` is a work folder a killed run left: named as setup names them, by a process that is gone, or by this one. */
export function isStaleWork(path: string): boolean {
  const m = WORK.exec(basename(path));
  if (!m) return false;
  const pid = Number(m[3]);
  return pid === process.pid || !running(pid);
}

/**
 * Copies a killed run moved aside to replace them, whose place is still empty: the run died between
 * moving the old copy out and renaming the new one in. Configs still name the place, so these go back.
 */
export function movedAside(base: string): { from: string; to: string }[] {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    const m = WORK.exec(n);
    const from = join(base, n);
    const to = join(base, m?.[1] ?? "");
    return m && m[2] === "old" && isStaleWork(from) && isCopy(from) && !existsSync(to) ? [{ from, to }] : [];
  });
}

/** Work folders in `base` that a killed run left, other than copies it moved aside, which go back instead. */
export function staleCopyWork(base: string): string[] {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  const aside = new Set(movedAside(base).map((m) => m.from));
  return names.map((n) => join(base, n)).filter((p) => isStaleWork(p) && !aside.has(p));
}

/** Puts back a copy a killed run moved aside, if its place is still empty. */
export function restoreMovedAside(from: string, to: string): boolean {
  if (existsSync(to) || !isCopy(from)) return false;
  renameSync(from, to);
  return true;
}

/**
 * Makes the copy: every file in a work folder of this run's own in `base`, checked against the plan's
 * hash, then the marker, then a rename into place. A run killed partway leaves only that work folder,
 * which a later run deletes. A copy already there that differs, from the same version built another
 * way, moves aside first and is deleted after. `folders` are the folders setup made for the copies,
 * which uninstall removes once they are empty.
 */
export function installCopy(plan: CopyPlan, folders: string[]): void {
  if (plan.problem) throw new Error(plan.problem);
  const open = othersCanChange(plan.dir);
  if (open) throw new Error(othersMessage(open));
  // Folders setup makes here only this user can change.
  mkdirSync(plan.base, { recursive: true, mode: 0o700 });
  // A copy of this version a killed run moved aside goes back first, so configs that name it work again.
  for (const m of movedAside(plan.base)) if (m.to === plan.dir) restoreMovedAside(m.from, m.to);
  for (const d of staleCopyWork(plan.base)) rmSync(d, { recursive: true, force: true });
  const tag = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const tmp = join(plan.base, `.${plan.version}.va.tmp-${tag}`);
  mkdirSync(tmp, { mode: 0o700 });
  try {
    for (const p of plan.packages) {
      for (const f of p.files ?? []) {
        const to = join(tmp, p.dest, f);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(join(p.src, f), to);
      }
    }
    if (hashCopy(tmp) !== plan.hash) throw new Error(`the files under ${plan.source} changed while setup copied them, so setup did not install the copy. Rerun setup.`);
    // A copy replaced in place keeps the list of configs setup registered it in.
    const configs = copyConfigs(plan.dir);
    const marker = { package: "verifyanything", version: plan.version, hash: plan.hash, source: plan.source, installedAt: new Date().toISOString(), folders, ...(configs.length ? { configs } : {}) };
    writeFileSync(join(tmp, COPY_MARKER), JSON.stringify(marker, null, 2) + "\n");
    let old: string | undefined;
    if (existsSync(plan.dir)) {
      if (!isCopy(plan.dir)) throw new Error(`${plan.dir} appeared and setup did not make it. Nothing was changed. Move it, then rerun setup.`);
      old = join(plan.base, `.${plan.version}.va.old-${tag}`);
      renameSync(plan.dir, old);
    }
    try {
      renameSync(tmp, plan.dir);
    } catch (e) {
      // The configs name plan.dir: put the copy that was there back.
      if (old) renameSync(old, plan.dir);
      throw e;
    }
    if (old) rmSync(old, { recursive: true, force: true });
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/** What to tell the person when another user can change `folder`, on the way to the copy. */
export function othersMessage(folder: string): string {
  return `${folder} can be changed by other users, so one of them could replace the server the agents start. Make it yours and writable only by you (chown, then chmod go-w ${folder}), then rerun setup.`;
}

/** Deletes a copy setup made, moving it aside first so a kill partway never leaves part of it at `dir`. */
export function removeCopy(dir: string): void {
  if (!isCopy(dir)) throw new Error(`${dir} is not a copy setup made, so it was left in place.`);
  const aside = join(dirname(dir), `.${basename(dir)}.va.old-${process.pid}-${randomBytes(4).toString("hex")}`);
  renameSync(dir, aside);
  rmSync(aside, { recursive: true, force: true });
}

/**
 * Whether config text names a path inside `dir`: as written, or with each backslash doubled, as JSON
 * and TOML basic strings hold a Windows path.
 */
export function namedIn(dir: string, text: string): boolean {
  // A Windows path may be written with / for \\, and in any letter case.
  const windows = /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(dir);
  const fold = (t: string): string => (windows ? t.replace(/\\\\/g, "\\").replace(/\\/g, "/").toLowerCase() : t);
  const escaped = dir.replace(/\\/g, "\\\\");
  const forms = windows ? [`${fold(dir)}/`, `${fold(dir)}"`, `${fold(dir)}'`] : [`${dir}/`, `${dir}\\`, `${escaped}\\\\`, `${dir}"`, `${dir}'`, `${escaped}"`];
  const body = fold(text);
  return forms.some((d) => body.includes(d));
}

/** Marker comment in the fixed CLI launcher script setup writes to `<copyBase>/bin/va` (or `va.cmd`). */
export const LAUNCHER_MARKER = "verifyanything-managed-launcher";
/** Companion metadata written next to the managed launcher so uninstall cleans up its folders and tracks skills. */
export const LAUNCHER_META = ".verifyanything-launcher.json";

/** Folder holding setup's fixed, unversioned `va` CLI launcher. */
export function launcherDir(home: string, realHome: boolean, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const base = copyBase(home, realHome, platform, env);
  return platform === "win32" ? win32.join(base, "bin") : join(base, "bin");
}

/** Full path to setup's fixed, unversioned `va` CLI launcher (`<copyBase>/bin/va` or `va.cmd`). */
export function managedLauncherPath(home: string, realHome: boolean, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const dir = launcherDir(home, realHome, platform, env);
  return platform === "win32" ? win32.join(dir, "va.cmd") : join(dir, "va");
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function shUnquote(q: string): string | undefined {
  if (q.length < 2 || !q.startsWith("'") || !q.endsWith("'")) return undefined;
  const inner = q.slice(1, -1);
  const parts = inner.split("'\\''");
  if (parts.some((p) => p.includes("'"))) return undefined;
  return parts.join("'");
}

function cmdEscapePercent(s: string): string {
  return s.replace(/%/g, "%%");
}

function cmdUnescapePercent(s: string): string {
  return s.replace(/%%/g, "%");
}

function isAbsoluteForPlatform(p: string, platform: "posix" | "win32"): boolean {
  return platform === "win32" ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(p) : p.startsWith("/");
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function realpathOrCopy(p: string): string {
  try {
    return realpathNative(p);
  } catch {
    return p;
  }
}

/**
 * Renders the fixed unversioned CLI launcher script that executes `script` with `node` by full path.
 * Never falls back to bare `node` or `npx` on PATH: if the saved Node or copy is missing, prints a
 * repair message to stderr and exits 127.
 */
export function renderManagedLauncher(node: string, script: string, platform: NodeJS.Platform = process.platform): string {
  const kind = platform === "win32" ? "win32" : "posix";
  if (/[\0\r\n]/.test(node) || /[\0\r\n]/.test(script)) {
    throw new Error("Launcher paths cannot contain line breaks or NUL bytes.");
  }
  if (!isAbsoluteForPlatform(node, kind) || !isAbsoluteForPlatform(script, kind)) {
    throw new Error("Launcher node and script paths must be absolute.");
  }
  if (kind === "win32") {
    if (node.includes('"') || script.includes('"')) {
      throw new Error("Windows launcher paths cannot contain double quotes.");
    }
    const qNode = cmdEscapePercent(node);
    const qScript = cmdEscapePercent(script);
    return [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      `REM ${LAUNCHER_MARKER}`,
      `if not exist "${qNode}" goto missing_node`,
      `if not exist "${qScript}" goto missing_script`,
      `"${qNode}" "${qScript}" %*`,
      "exit /b %ERRORLEVEL%",
      ":missing_node",
      `echo "Verify Anything launcher: Node was not found at ${qNode}. Rerun npx verifyanything@latest setup from your home folder." 1>&2`,
      "exit /b 127",
      ":missing_script",
      `echo "Verify Anything launcher: Verify Anything was not found at ${qScript}. Rerun npx verifyanything@latest setup from your home folder." 1>&2`,
      "exit /b 127",
      "",
    ].join("\r\n");
  }
  return [
    "#!/bin/sh",
    `# ${LAUNCHER_MARKER}`,
    `NODE=${shQuote(node)}`,
    `SCRIPT=${shQuote(script)}`,
    'if [ ! -x "$NODE" ]; then',
    `  printf '%s\\n' "Verify Anything launcher: Node was not found at $NODE. Rerun npx verifyanything@latest setup from your home folder." >&2`,
    "  exit 127",
    "fi",
    'if [ ! -f "$SCRIPT" ]; then',
    `  printf '%s\\n' "Verify Anything launcher: Verify Anything was not found at $SCRIPT. Rerun npx verifyanything@latest setup from your home folder." >&2`,
    "  exit 127",
    "fi",
    'exec "$NODE" "$SCRIPT" "$@"',
    "",
  ].join("\n");
}

/**
 * Parses a managed launcher script and verifies it matches the exact template byte-for-byte with
 * absolute, platform-appropriate paths. Any structural edit returns undefined.
 */
export function parseManagedLauncher(text: string): { node: string; script: string; platform: "posix" | "win32" } | undefined {
  if (text.startsWith(`#!/bin/sh\n# ${LAUNCHER_MARKER}\n`)) {
    const nodeLine = /^NODE=(.+)$/m.exec(text)?.[1];
    const scriptLine = /^SCRIPT=(.+)$/m.exec(text)?.[1];
    if (!nodeLine || !scriptLine) return undefined;
    const node = shUnquote(nodeLine);
    const script = shUnquote(scriptLine);
    if (!node || !script || !isAbsoluteForPlatform(node, "posix") || !isAbsoluteForPlatform(script, "posix")) return undefined;
    try {
      if (renderManagedLauncher(node, script, "linux") !== text) return undefined;
    } catch {
      return undefined;
    }
    return { node, script, platform: "posix" };
  }
  if (text.startsWith(`@echo off\r\nsetlocal DisableDelayedExpansion\r\nREM ${LAUNCHER_MARKER}\r\n`)) {
    const nodeLine = /^if not exist "([^"]+)" goto missing_node\r?$/m.exec(text)?.[1];
    const scriptLine = /^if not exist "([^"]+)" goto missing_script\r?$/m.exec(text)?.[1];
    if (!nodeLine || !scriptLine) return undefined;
    const node = cmdUnescapePercent(nodeLine);
    const script = cmdUnescapePercent(scriptLine);
    if (!node || !script || !isAbsoluteForPlatform(node, "win32") || !isAbsoluteForPlatform(script, "win32")) return undefined;
    try {
      if (renderManagedLauncher(node, script, "win32") !== text) return undefined;
    } catch {
      return undefined;
    }
    return { node, script, platform: "win32" };
  }
  return undefined;
}

export type LauncherMetaState =
  | { state: "none"; path: string }
  | { state: "ours"; path: string; hash: string; previousHash?: string; folders: string[]; skills: string[]; raw: Record<string, unknown> }
  | { state: "foreign"; path: string }
  | { state: "unreadable"; path: string; error: string };

/** Lock file guarding managed launcher metadata, skill publication, and launcher removal. */
export const LAUNCHER_LOCK = ".verifyanything-launcher.lock";

/** True when `p` resolves to a regular file executable by the current user (on POSIX). */
export function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform !== "win32") accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when `p` resolves to a regular file readable by the current user. */
export function isReadableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const LAUNCHER_META_KEYS = new Set(["package", "installedAt", "hash", "previousHash", "folders", "skills"]);

const activeLocks = new Set<string>();
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(WAIT_BUF, 0, 0, ms);
}

function readLockInfo(path: string): { stale: boolean; regular: boolean; pid?: number } | undefined {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return { stale: false, regular: false };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const pid = (parsed as { pid?: unknown }).pid;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
        return { stale: pid !== process.pid && !running(pid), regular: true, pid };
      }
    }
  } catch {
    // Empty or half-written while the owner finishes writing its metadata.
  }
  return { stale: Date.now() - st.mtimeMs > 2_000, regular: true };
}

function tryClearStaleLock(lockPath: string): boolean {
  const recover = `${lockPath}.recover`;
  let fd: number | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fd = openSync(recover, "wx", 0o600);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST" && attempt === 0) {
        const rInfo = readLockInfo(recover);
        if (rInfo?.stale) {
          rmSync(recover, { force: true });
          continue;
        }
      }
      return false;
    }
  }
  if (fd === undefined) return false;
  try {
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n");
    } finally {
      closeSync(fd);
    }
    const info = readLockInfo(lockPath);
    if (info?.stale) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    rmSync(recover, { force: true });
  }
}

/**
 * Serializes setup and uninstall critical sections across processes using an atomic lock file.
 * Re-entrant within the same process and recovers locks left behind by dead PIDs.
 */
export function withSetupLock<T>(lockPath: string, fn: () => T, timeoutMs = 10_000): T {
  const key = join(realpathOrCopy(dirname(lockPath)), basename(lockPath));
  if (activeLocks.has(key)) return fn();
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = openSync(key, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }) + "\n");
      } finally {
        closeSync(fd);
      }
      activeLocks.add(key);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const info = readLockInfo(key);
      if (info === undefined) continue;
      if (info.stale && tryClearStaleLock(key)) continue;
      if (Date.now() >= deadline) {
        const who = info.pid ? ` (pid ${info.pid})` : "";
        throw new Error(`Timed out waiting for setup lock at ${key}${who}. Another Verify Anything setup or uninstall process may still be running.`);
      }
      sleepSync(Math.min(25, Math.max(1, deadline - Date.now())));
    }
  }
  try {
    return fn();
  } finally {
    activeLocks.delete(key);
    try {
      const parsed: unknown = JSON.parse(readFileSync(key, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { token?: unknown }).token === token) {
        unlinkSync(key);
      }
    } catch {
      // Already removed or unreadable.
    }
  }
}

/** Serializes launcher metadata updates, skill publication, and launcher removal across setup processes. */
export function withLauncherLock<T>(dir: string, fn: () => T): T {
  return withSetupLock(join(dir, LAUNCHER_LOCK), fn);
}

/** Inspects whether a path is one of setup's launcher lock files (`.verifyanything-launcher.lock` or `.recover`). */
export function isLauncherLockName(path: string): boolean {
  const name = basename(path);
  return name === LAUNCHER_LOCK || name === `${LAUNCHER_LOCK}.recover`;
}

/** Inspects a launcher lock file's live/stale/foreign status. */
export function inspectLauncherLock(path: string): "none" | "stale" | "live" | "foreign" {
  if (!isLauncherLockName(path)) return "foreign";
  const info = readLockInfo(path);
  if (info === undefined) return "none";
  if (!info.regular) return "foreign";
  return info.stale ? "stale" : "live";
}

/** Stale launcher lock files in `dir` left behind by dead processes. */
export function staleLauncherLocks(dir: string): string[] {
  return [join(dir, LAUNCHER_LOCK), join(dir, `${LAUNCHER_LOCK}.recover`)].filter((p) => inspectLauncherLock(p) === "stale");
}

/** Clears a stale launcher lock file safely through the lock-recovery path (never deleting a live lock or non-file). */
export function clearStaleLockFile(path: string): boolean {
  const name = basename(path);
  if (name === LAUNCHER_LOCK) return tryClearStaleLock(path);
  if (name === `${LAUNCHER_LOCK}.recover`) {
    const info = readLockInfo(path);
    if (info?.regular && info.stale) {
      rmSync(path, { force: true });
      return true;
    }
  }
  return false;
}

/** Inspects `<copyBase>/bin/.verifyanything-launcher.json`, distinguishing setup's record from foreign or unreadable files. */
export function inspectLauncherMeta(dir: string): LauncherMetaState {
  const path = join(dir, LAUNCHER_META);
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "none", path };
    return { state: "unreadable", path, error: (e as Error).message };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { state: "foreign", path };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { state: "unreadable", path, error: (e as Error).message };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "foreign", path };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "foreign", path };
  const raw = parsed as Record<string, unknown>;
  if (!Object.keys(raw).every((k) => LAUNCHER_META_KEYS.has(k))) return { state: "foreign", path };
  if (raw.package !== "verifyanything") return { state: "foreign", path };
  if (typeof raw.installedAt !== "string") return { state: "foreign", path };
  if (typeof raw.hash !== "string" || !SHA256_RE.test(raw.hash)) return { state: "foreign", path };
  if (raw.previousHash !== undefined && (typeof raw.previousHash !== "string" || !SHA256_RE.test(raw.previousHash))) return { state: "foreign", path };
  if (!Array.isArray(raw.folders) || !raw.folders.every((f): f is string => typeof f === "string")) return { state: "foreign", path };
  if (!Array.isArray(raw.skills) || !raw.skills.every((s): s is string => typeof s === "string" && isAbsolute(s))) return { state: "foreign", path };
  return { state: "ours", path, hash: raw.hash, previousHash: raw.previousHash, folders: raw.folders, skills: raw.skills, raw };
}

export type ManagedLauncherState =
  | { state: "none"; path: string }
  | { state: "ours"; path: string; node: string; script: string; text: string; executable: boolean }
  | { state: "foreign"; path: string; text?: string }
  | { state: "unreadable"; path: string; error: string };

/**
 * Inspects `<copyBase>/bin/va` (or `va.cmd`) on disk. Symlinks, missing/foreign metadata, and any
 * edit (even changing only NODE/SCRIPT paths) count as foreign via the recorded SHA-256 digest.
 */
export function inspectManagedLauncher(path: string, platform: NodeJS.Platform = process.platform): ManagedLauncherState {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "none", path };
    return { state: "unreadable", path, error: (e as Error).message };
  }
  if (st.isSymbolicLink()) {
    const refs: string[] = [];
    try {
      const link = readlinkSync(path);
      refs.push(link);
      const resolved = resolve(realpathOrCopy(dirname(path)), link);
      refs.push(resolved, realpathOrCopy(resolved));
    } catch {
      // Unreadable link target.
    }
    return { state: "foreign", path, text: refs.length ? [...new Set(refs)].join("\n") : undefined };
  }
  if (!st.isFile()) return { state: "foreign", path };
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(path);
  } catch (e) {
    return { state: "unreadable", path, error: (e as Error).message };
  }
  const text = rawBytes.toString("utf8");
  const parsed = parseManagedLauncher(text);
  const expectedKind = platform === "win32" ? "win32" : "posix";
  if (!parsed || parsed.platform !== expectedKind) return { state: "foreign", path, text };
  const meta = inspectLauncherMeta(dirname(path));
  if (meta.state === "unreadable") return { state: "unreadable", path: meta.path, error: meta.error };
  if (meta.state !== "ours") return { state: "foreign", path, text };
  const digest = sha256Hex(rawBytes);
  if (digest !== meta.hash && digest !== meta.previousHash) return { state: "foreign", path, text };
  let executable = platform === "win32";
  if (!executable) {
    executable = (st.mode & 0o111) !== 0;
    if (executable && process.platform !== "win32") {
      try {
        accessSync(path, constants.X_OK);
      } catch {
        executable = false;
      }
    }
  }
  return { state: "ours", path, node: parsed.node, script: parsed.script, text, executable };
}

/** The folders recorded in the launcher's metadata file, limited to `home`. */
export function launcherMetaFolders(dir: string, home: string): string[] {
  const meta = inspectLauncherMeta(dir);
  return meta.state === "ours" ? meta.folders.filter((f) => within(home, f)) : [];
}

/** The skill paths recorded in the launcher's metadata file (across custom agent home dirs). */
export function launcherMetaSkills(dir: string): string[] {
  const meta = inspectLauncherMeta(dir);
  return meta.state === "ours" ? meta.skills : [];
}

/**
 * Records a skill path in the launcher's metadata file atomically so uninstall sees skills under
 * custom env vars. Throws when metadata is missing, foreign, or unwritable so callers never publish
 * an unrecorded skill.
 */
export function recordLauncherSkill(dir: string, skillPath: string): void {
  if (!existsSync(dir)) {
    throw new Error(`${join(dir, LAUNCHER_META)} is missing or not setup's launcher record, so setup could not record ${skillPath}.`);
  }
  withLauncherLock(dir, () => {
    const meta = inspectLauncherMeta(dir);
    if (meta.state === "unreadable") throw new Error(`${meta.path} could not be read (${meta.error}), so setup could not record ${skillPath}.`);
    if (meta.state !== "ours") throw new Error(`${meta.path} is missing or not setup's launcher record, so setup could not record ${skillPath}.`);
    if (meta.skills.includes(skillPath)) return;
    const record: Record<string, unknown> = { ...meta.raw, skills: [...meta.skills, skillPath] };
    writeMetaAtomic(dir, meta.path, record);
  });
}

const LAUNCHER_WORK = /^\.(?:va(?:\.cmd)?|\.verifyanything-launcher\.json)\.va\.(?:tmp|old)-(\d+)-[0-9a-f]{8}$/;

/** True when `path`'s filename matches setup's launcher temp/old work-file naming pattern. */
export function isLauncherWorkName(path: string): boolean {
  return LAUNCHER_WORK.test(basename(path));
}

/** True when `path` is a regular stale launcher work file from a dead process (or this process). */
export function isStaleLauncherWork(path: string): boolean {
  const m = LAUNCHER_WORK.exec(basename(path));
  if (!m) return false;
  const pid = Number(m[1]);
  if (pid !== process.pid && running(pid)) return false;
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Stale work files (only regular files matching LAUNCHER_WORK, never locks/dirs/symlinks/FIFOs) left in `<copyBase>/bin`. */
export function staleLauncherWork(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    const p = join(dir, n);
    if (isStaleLauncherWork(p)) out.push(p);
  }
  return out;
}

function writeMetaAtomic(dir: string, metaPath: string, record: Record<string, unknown>): void {
  const metaTmp = join(dir, `.${LAUNCHER_META}.va.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(metaTmp, JSON.stringify(record, null, 2) + "\n");
    renameSync(metaTmp, metaPath);
  } catch (e) {
    rmSync(metaTmp, { force: true });
    throw e;
  }
}

/** Atomically writes setup's managed CLI launcher and its digest-bearing metadata record into `<copyBase>/bin`. */
export function installManagedLauncher(
  path: string,
  node: string,
  script: string,
  folders: string[],
  skills: string[],
  platform: NodeJS.Platform = process.platform,
): void {
  const open = othersCanChange(path);
  if (open) throw new Error(othersMessage(open));
  const dir = dirname(path);
  const preMeta = inspectLauncherMeta(dir);
  if (preMeta.state === "foreign") {
    throw new Error(`${preMeta.path} exists and setup did not create it. Move it, then rerun setup.`);
  }
  if (preMeta.state === "unreadable") {
    throw new Error(`${preMeta.path} could not be read (${preMeta.error}). Fix or move it, then rerun setup.`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  withLauncherLock(dir, () => {
    const existingMeta = inspectLauncherMeta(dir);
    if (existingMeta.state === "foreign") {
      throw new Error(`${existingMeta.path} exists and setup did not create it. Move it, then rerun setup.`);
    }
    if (existingMeta.state === "unreadable") {
      throw new Error(`${existingMeta.path} could not be read (${existingMeta.error}). Fix or move it, then rerun setup.`);
    }
    for (const stale of staleLauncherWork(dir)) rmSync(stale, { force: true });
    const content = renderManagedLauncher(node, script, platform);
    const newHash = sha256Hex(content);
    let oldHash: string | undefined;
    try {
      if (lstatSync(path).isFile()) oldHash = sha256Hex(readFileSync(path));
    } catch {
      // No existing launcher file.
    }
    const tag = `${process.pid}-${randomBytes(4).toString("hex")}`;
    const prevFolders = existingMeta.state === "ours" ? existingMeta.folders : [];
    const prevSkills = existingMeta.state === "ours" ? existingMeta.skills : [];
    const baseMeta: Record<string, unknown> = {
      package: "verifyanything",
      installedAt: new Date().toISOString(),
      hash: newHash,
      folders: [...new Set([...prevFolders, ...folders])],
      skills: [...new Set([...prevSkills, ...skills])],
    };
    const metaPath = join(dir, LAUNCHER_META);
    // Write metadata first (keeping previousHash across an in-place update) so a crash at any point
    // never leaves an installed launcher whose digest is unrecognized.
    writeMetaAtomic(dir, metaPath, oldHash && oldHash !== newHash ? { ...baseMeta, previousHash: oldHash } : baseMeta);
    const tmp = join(dir, `.${basename(path)}.va.tmp-${tag}`);
    try {
      writeFileSync(tmp, content, platform === "win32" ? {} : { mode: 0o755 });
      if (platform !== "win32") chmodSync(tmp, 0o755);
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    if (oldHash && oldHash !== newHash) {
      writeMetaAtomic(dir, metaPath, baseMeta);
    }
  });
}

/** Removes setup's managed CLI launcher and metadata, refusing if the launcher is no longer ours. */
export function removeManagedLauncher(path: string, platform: NodeJS.Platform = process.platform): void {
  const dir = dirname(path);
  withLauncherLock(dir, () => {
    const st = inspectManagedLauncher(path, platform);
    if (st.state !== "ours") throw new Error(`${path} is not a launcher setup created, so it was left in place.`);
    rmSync(path, { force: true });
    rmSync(join(dir, LAUNCHER_META), { force: true });
    for (const stale of staleLauncherWork(dir)) rmSync(stale, { force: true });
    for (const staleLock of staleLauncherLocks(dir)) {
      if (staleLock.endsWith(".recover")) rmSync(staleLock, { force: true });
    }
  });
}

/** Non-empty when `dir` cannot be safely appended to PATH because it contains the OS PATH delimiter. */
export function launcherBinPathIssue(dir: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const sepChar = platform === "win32" ? ";" : ":";
  if (dir.includes(sepChar)) {
    return `${dir} contains "${sepChar}", so it cannot be placed on PATH without splitting into separate entries.`;
  }
  return undefined;
}

/**
 * Returns `optsEnv` with setup's verified managed launcher bin folder appended to PATH when it is
 * ours, executable, user-owned, and representable on PATH — unless the caller explicitly overrode PATH.
 */
export function withManagedLauncherPath(optsEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  const windows = process.platform === "win32";
  if (optsEnv && Object.keys(optsEnv).some((k) => (windows ? k.toUpperCase() === "PATH" : k === "PATH"))) {
    return optsEnv;
  }
  const env = { ...process.env, ...optsEnv };
  const vaHomeKey = Object.keys(env).find((k) => (windows ? k.toUpperCase() === "VA_HOME" : k === "VA_HOME"));
  const vaHome = vaHomeKey ? env[vaHomeKey] : undefined;
  let home = homedir();
  let realHome = true;
  if (vaHome) {
    const resolved = resolve(vaHome);
    try {
      if (!statSync(resolved).isDirectory()) return optsEnv;
      realHome = realpathOrCopy(resolved) === realpathOrCopy(home);
      home = realHome ? home : resolved;
    } catch {
      return optsEnv;
    }
  }
  const path = managedLauncherPath(home, realHome, process.platform, env);
  const st = inspectManagedLauncher(path, process.platform);
  if (st.state !== "ours" || !st.executable || othersCanChange(path)) return optsEnv;
  if (!isExecutableFile(st.node) || !isReadableFile(st.script)) return optsEnv;
  const copyCheck = inspectManagedCopy(dirname(dirname(st.script)), copyBase(home, realHome, process.platform, env), process.platform);
  if (copyCheck.managed && !copyCheck.ok) return optsEnv;
  const dir = dirname(path);
  if (launcherBinPathIssue(dir, process.platform)) return optsEnv;
  const pathKey = Object.keys(env).find((k) => (windows ? k.toUpperCase() === "PATH" : k === "PATH")) ?? "PATH";
  const hasPath = Object.prototype.hasOwnProperty.call(env, pathKey) && env[pathKey] !== undefined;
  const existing = env[pathKey] ?? "";
  const entries = windows ? existing.split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1")) : existing.split(":");
  const norm = (d: string): string => (windows ? win32.normalize(d).replace(/[\\/]+$/, "").toLowerCase() : posix.resolve(d));
  if (entries.some((d) => d && norm(d) === norm(dir))) return optsEnv;
  const sepChar = windows ? ";" : ":";
  let nextPath: string;
  if (!hasPath) {
    const sysRootKey = windows ? Object.keys(env).find((k) => k.toUpperCase() === "SYSTEMROOT") : undefined;
    const sysRoot = (sysRootKey && env[sysRootKey]) || "C:\\Windows";
    const fallback = windows ? `${win32.join(sysRoot, "System32")};${sysRoot}` : "/usr/bin:/bin";
    nextPath = `${fallback}${sepChar}${dir}`;
  } else if (existing === "") {
    nextPath = windows ? dir : `${sepChar}${dir}`;
  } else {
    nextPath = `${existing}${sepChar}${dir}`;
  }
  return { ...optsEnv, [pathKey]: nextPath };
}
