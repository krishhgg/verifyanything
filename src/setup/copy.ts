import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";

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
  if (platform === "darwin") return join(home, "Library", "Application Support", "verifyanything");
  const data = realHome && env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share");
  return join(data, "verifyanything");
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

/** The folder Node loads package `name` from for code in `from`: node_modules/<name> in `from` or the nearest folder above it. */
function findPackage(from: string, name: string): string | undefined {
  for (let d = from; ; d = dirname(d)) {
    if (basename(d) !== "node_modules") {
      const p = join(d, "node_modules", name);
      if (existsSync(join(p, "package.json"))) return realpathSync(p);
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
  const top = realpathSync(root);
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
      const real = realpathSync(abs);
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
  return hash !== undefined && hashCopy(dir) === hash ? "current" : "stale";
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
  if (process.platform === "win32" || (io.uid === undefined && typeof process.getuid !== "function")) return undefined;
  const uid = io.uid ?? process.getuid!();
  let existing = dir;
  while (!io.exists(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const folders = new Set<string>();
  // Both the path as written and the folders its links lead to.
  for (let p = existing; ; p = dirname(p)) {
    folders.add(p);
    if (dirname(p) === p) break;
  }
  try {
    for (let p = io.realpath(existing); ; p = dirname(p)) {
      folders.add(p);
      if (dirname(p) === p) break;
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
