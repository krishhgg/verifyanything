import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { inProbeFolder, probe, probeEnv, probeProgram, programFile } from "./exec.js";
import { clientStatus, makeContext, resolveHome, skillRoots, type ClientStatus, type SetupContext } from "../setup/clients.js";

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

function playwrightBrowsersDir(home: string): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "darwin") return join(home, "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return join(home === homedir() ? (process.env.LOCALAPPDATA ?? home) : join(home, "AppData", "Local"), "ms-playwright");
  return join(home, ".cache", "ms-playwright");
}

export function findTlaJar(home = homeOf()): string | undefined {
  const candidates = [
    process.env.VA_TLA2TOOLS_JAR,
    process.env.TLA2TOOLS_JAR,
    join(home, ".cache", "verifyanything", "tla2tools.jar"),
    join(home, "tla2tools.jar"),
    join(home, ".tlaplus", "tla2tools.jar"),
    "/usr/local/lib/tla2tools.jar",
    "/usr/share/java/tla2tools.jar",
    "/opt/tla2tools.jar",
  ].filter((x): x is string => Boolean(x));
  return candidates.find((c) => existsSync(c));
}

function skillInstalled(name: string, ctx: SetupContext): string | undefined {
  const home = ctx.home;
  // The folders setup installs skills to, which follow $CLAUDE_CONFIG_DIR and $CODEX_HOME on the real home.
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
 * The Java on PATH and its major version. `java -version` prints to stderr: `openjdk version "21.0.2"`,
 * or `java version "1.8.0_392"` for Java 8 and older, whose major version is the second number.
 */
function javaVersion(avoid: string[]): { line: string; major: number } | undefined {
  const java = probeProgram("java", avoid);
  if (!java) return undefined;
  const r = inProbeFolder((cwd) => spawnSync(java, ["-version"], { cwd, env: probeEnv(avoid), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }));
  if (r.error || r.status !== 0) return undefined;
  const text = `${r.stderr ?? ""}\n${r.stdout ?? ""}`;
  const line = text.split("\n").find((l) => /version\s+"/.test(l))?.trim() ?? text.trim().split("\n")[0]!.trim();
  const m = /version\s+"(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return { line, major: 0 };
  const first = Number(m[1]);
  return { line, major: first === 1 ? Number(m[2] ?? 0) : first };
}

/**
 * Which tools each lane needs and whether they are installed. It only looks: no program from the repo
 * runs, and no tool reads the repo's config. Probes run from an empty folder of their own, with the
 * repo's folders and node_modules taken off PATH (see probe in exec.ts). Kani is found by its cargo-kani
 * program, since `cargo kani` would read the repo's .cargo/config.toml, where an alias can run its code.
 */
export function runDoctor(repoInput?: string, opts: { home?: string } = {}): DoctorReport {
  const repo = repoInput ? resolve(repoInput) : undefined;
  const avoid = repo ? [repo] : [];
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

  // e2e
  const localBin = (bin: string): string | undefined => {
    if (!repo) return undefined;
    const p = join(repo, "node_modules", ".bin", bin);
    return existsSync(p) ? p : undefined;
  };
  const pw = localBin("playwright");
  add({
    id: "playwright",
    area: "e2e",
    label: "Playwright in this repo",
    ok: Boolean(pw),
    detail: pw ? pw : repo ? "not installed in node_modules" : "no repo given",
    remedy: pw ? undefined : "For a web app: npm init playwright@latest (or use e2e from TesterArmy: npx e2e init).",
  });
  const browsersDir = playwrightBrowsersDir(home);
  const browsers = existsSync(browsersDir) ? readdirSync(browsersDir).filter((d) => /^(chromium|firefox|webkit)/.test(d)) : [];
  add({
    id: "playwright-browsers",
    area: "e2e",
    label: "Playwright browsers",
    ok: browsers.length > 0,
    detail: browsers.length ? browsers.join(", ") : `none in ${browsersDir}`,
    remedy: browsers.length ? undefined : "npx playwright install chromium",
  });
  const e2eBin = localBin("e2e");
  add({ id: "e2e", area: "e2e", label: "e2e (TesterArmy) in this repo", ok: Boolean(e2eBin), detail: e2eBin ?? "not installed", remedy: e2eBin ? undefined : "Optional for web and mobile apps: npx e2e init" });
  const ffmpeg = programFile("ffmpeg", avoid);
  add({ id: "ffmpeg", area: "e2e", label: "ffmpeg (turn recordings into GIFs)", ok: Boolean(ffmpeg), detail: ffmpeg ?? "not found", remedy: ffmpeg ? undefined : "Optional: install ffmpeg to convert video evidence to GIFs for PRs." });

  // formal
  const java = javaVersion(avoid);
  const javaOk = java !== undefined && java.major >= 11;
  add({
    id: "java",
    area: "formal",
    label: "Java 11+ (runs the TLA+ model checker)",
    ok: javaOk,
    detail: java?.line ?? "not found",
    remedy: javaOk ? undefined : java ? "TLC needs Java 11 or newer. Install a newer JDK (for example Temurin) and put it first on PATH." : "Install a JDK 11 or newer (for example Temurin) to run TLC.",
  });
  const jar = findTlaJar(home);
  add({
    id: "tla2tools",
    area: "formal",
    label: "tla2tools.jar (TLC)",
    ok: Boolean(jar),
    detail: jar ?? "not found",
    remedy: jar ? undefined : "mkdir -p ~/.cache/verifyanything && curl -L -o ~/.cache/verifyanything/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar",
  });
  const lake = programFile("lake", avoid) ?? programFile("lean", avoid);
  add({ id: "lean", area: "formal", label: "Lean 4", ok: Boolean(lake), detail: lake ?? "not found", remedy: lake ? undefined : "Optional: curl https://elan.lean-lang.org/elan-init.sh -sSf | sh" });
  const quint = programFile("quint", avoid);
  add({ id: "quint", area: "formal", label: "Quint", ok: Boolean(quint), detail: quint ?? "not found", remedy: quint ? undefined : "Optional: npm i -g @informalsystems/quint" });
  if (repo && existsSync(join(repo, "Cargo.toml"))) {
    const kani = probeProgram("cargo-kani", avoid);
    add({ id: "kani", area: "formal", label: "Kani (Rust)", ok: Boolean(kani), detail: kani ?? "not installed", remedy: kani ? undefined : "cargo install --locked kani-verifier && cargo kani setup" });
  }

  // property
  if (repo && (existsSync(join(repo, "pyproject.toml")) || existsSync(join(repo, "requirements.txt")) || existsSync(join(repo, "setup.py")))) {
    // The installed package's metadata gives its version without importing it, so none of its code runs either.
    const hyp = probe("python3", ["-E", "-c", "import importlib.metadata as m; print(m.version('hypothesis'))"], { avoid });
    add({ id: "hypothesis", area: "property", label: "Hypothesis (Python)", ok: hyp.ok, detail: hyp.ok ? `hypothesis ${hyp.output}` : "not installed", remedy: hyp.ok ? undefined : "pip install hypothesis" });
  }
  if (repo && existsSync(join(repo, "package.json"))) {
    const fc = existsSync(join(repo, "node_modules", "fast-check"));
    add({ id: "fast-check", area: "property", label: "fast-check (JS/TS)", ok: fc, detail: fc ? "installed" : "not installed", remedy: fc ? undefined : "npm i -D fast-check" });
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

  const clients = clientStatus(ctx);
  return { repo, probes, clients };
}
