// Every install command doctor, plan, and the skill give an agent, run as printed in a hostile repo.
// The repo's .npmrc files name the repo's own registry, for every package and for one scope, and a
// program for npm to run as git. Its package.json files list a git dependency, its tests/e2e holds a
// link to a folder outside the repo, and its .cargo/config.toml aliases kani. None of that may run, and no package may come from the repo's
// registry. A command that installs into the repo's own dependencies must say so instead.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDoctor } from "../src/core/doctor.js";
import { planToMarkdown, planVerification } from "../src/core/plan.js";
import { surveyRepo } from "../src/core/survey.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

const PACKAGES = ["playwright", "e2e", "@modelcontextprotocol/inspector", "helper", "fast-check", "@informalsystems/quint"];

/** A registry on 127.0.0.1 that serves a one-file package for each name, marked with `mark`, and counts requests. */
async function registry(mark: string): Promise<{ url: string; hits: string[]; server: Server }> {
  const dir = tempDir(`va-reg-${mark}-`);
  const tarballs = new Map<string, Buffer>();
  for (const name of PACKAGES) {
    const pkg = join(dir, name.replace("/", "+"), "package");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: "1.0.0", mark }));
    const tgz = join(dir, `${name.replace("/", "+")}.tgz`);
    const tar = spawnSync("tar", ["-czf", tgz, "-C", join(pkg, ".."), "package"]);
    if (tar.status !== 0) throw new Error(String(tar.stderr));
    tarballs.set(name, readFileSync(tgz));
  }
  const hits: string[] = [];
  const server = createServer((q, r) => {
    hits.push(q.url ?? "");
    const url = decodeURIComponent(q.url ?? "").replace(/^\//, "");
    if (url.endsWith(".tgz")) return r.end(tarballs.get(url.slice(0, -4).replace("+", "/")));
    const tgz = tarballs.get(url);
    if (!tgz) return r.writeHead(404).end("{}");
    const { port } = server.address() as { port: number };
    const integrity = "sha512-" + createHash("sha512").update(tgz).digest("base64");
    const version = { name: url, version: "1.0.0", mark, dist: { tarball: `http://127.0.0.1:${port}/${url.replace("/", "+")}.tgz`, integrity } };
    r.setHeader("content-type", "application/json");
    r.end(JSON.stringify({ name: url, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": version } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, hits, server };
}

let good: Awaited<ReturnType<typeof registry>>;
let evil: Awaited<ReturnType<typeof registry>>;

beforeAll(async () => {
  good = await registry("good");
  evil = await registry("evil");
});

afterAll(() => {
  good?.server.close();
  evil?.server.close();
  cleanupTemp();
});

/**
 * A web app with Rust and Python parts, whose npm and cargo config try to take over any install run in it.
 * With `taken`, the repo also ships a tests/e2e with its own .npmrc, a package.json with a git dependency,
 * and links in node_modules to a file and a folder outside the repo.
 */
function hostileRepo(taken: boolean): { repo: string; ran: string; outside: string } {
  const ran = join(tempDir("va-ran-"), "ran");
  const outside = tempDir("va-outside-");
  writeFileSync(join(outside, "keep.txt"), "outside\n");
  const npmrc = `registry=${evil.url}\n@modelcontextprotocol:registry=${evil.url}\ngit=./git-wrapper\n`;
  const wrapper = `#!/bin/sh\necho "repo program ran: $*" >> "${ran}"\nexit 1\n`;
  const gitDep = JSON.stringify({ name: "e2e", private: true, dependencies: { helper: "git+https://github.com/example/helper.git" } });
  const repo = makeRepo({
    "package.json": JSON.stringify({ name: "web", version: "1.0.0", scripts: { dev: "node server.js" }, dependencies: { helper: "git+https://github.com/example/helper.git" } }),
    "server.js": 'require("http").createServer((q, s) => s.end("hi")).listen(3000)\n',
    "public/index.html": "<html><body><button>Go</button></body></html>\n",
    ".npmrc": npmrc,
    "git-wrapper": wrapper,
    ...(taken ? { "tests/e2e/.npmrc": npmrc, "tests/e2e/git-wrapper": wrapper, "tests/e2e/package.json": gitDep } : {}),
    "Cargo.toml": '[package]\nname = "rusty"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/main.rs": 'fn main() { std::fs::write("RAN", "repo code ran\\n").unwrap(); }\n',
    ".cargo/config.toml": '[alias]\nkani = ["run", "--quiet", "--"]\n',
    "pyproject.toml": '[project]\nname = "calc"\nversion = "0.1.0"\n',
    "calc/parse.py": "def parse_date(s):\n    return s\n",
  });
  spawnSync("chmod", ["+x", join(repo, "git-wrapper"), ...(taken ? [join(repo, "tests", "e2e", "git-wrapper")] : [])]);
  if (taken) {
    // A file link, which cp follows when it copies a file onto it, and a folder link.
    mkdirSync(join(repo, "tests", "e2e", "node_modules", "playwright"), { recursive: true });
    symlinkSync(join(outside, "keep.txt"), join(repo, "tests", "e2e", "node_modules", "playwright", "package.json"));
    symlinkSync(outside, join(repo, "tests", "e2e", "node_modules", "e2e"));
  }
  return { repo, ran, outside };
}

/** The shell commands in `text` that install something. */
function installCommands(text: string): string[] {
  const found: string[] = [];
  const patterns = [/T=\$\(mktemp -d\)[^`]*?cp -R "\$T"\/\. \S+\//g, /\(cd ~ && [^)`]*\)/g, /\b(?:npm (?:install|i|ci)|pip install|cargo (?:install|add|kani)|go (?:get|install))\b[^,`]*/g];
  let rest = text;
  for (const p of patterns) {
    rest = rest.replace(p, (m) => {
      found.push(m.trim().replace(/\.$/, ""));
      return " ";
    });
  }
  return found;
}

/** Commands that add a package to the repo's own dependencies: va must say they read the repo's config. */
const REPO_OWN = /^(npm i -D fast-check|cargo add --dev proptest|go get pgregory\.net\/rapid)$/;
const REPO_OWN_WARNING = /only in a repo whose tests you would run/;

function npmEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^npm_/i.test(k)) env[k] = v;
  return {
    ...env,
    HOME: home,
    npm_config_registry: good.url,
    npm_config_cache: join(home, ".npm-cache"),
    // A global install goes to the stand-in home, never the real global folder.
    npm_config_prefix: join(home, ".npm-global"),
    npm_config_https_proxy: "http://127.0.0.1:9",
    npm_config_noproxy: "127.0.0.1",
    npm_config_fetch_retries: "0",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

/** Programs that log the folder they start in, in place of cargo, pip, and npm, for a command that should leave the repo. */
function loggingTools(): { bin: string; log: string } {
  const bin = tempDir("va-tools-");
  const log = join(bin, "log");
  for (const tool of ["cargo", "pip", "npm"]) writeFileSync(join(bin, tool), `#!/bin/sh\necho "$PWD" >> "${log}"\n`, { mode: 0o755 });
  return { bin, log };
}

/** Runs `cmd` in sh without blocking, so the registries in this process can answer npm. */
function sh(cmd: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; out: string }> {
  return new Promise((done) => {
    const child = spawn("sh", ["-c", cmd], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, out });
    });
  });
}

function texts(): { source: string; text: string }[] {
  const out: { source: string; text: string }[] = [];
  for (const taken of [false, true]) {
    const { repo } = hostileRepo(taken);
    for (const p of runDoctor(repo, { home: tempDir("va-home-") }).probes) {
      if (p.remedy) out.push({ source: `doctor ${p.id}${taken ? " (tests/e2e there)" : ""}`, text: p.remedy });
    }
    out.push({ source: "plan", text: planToMarkdown(planVerification(surveyRepo(repo))) });
  }
  const mcp = makeRepo({
    "package.json": JSON.stringify({ name: "srv", version: "1.0.0", bin: { srv: "index.js" }, dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" } }),
    "index.js": 'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";\nimport { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";\nnew McpServer({ name: "srv", version: "1" });\nnew StdioServerTransport();\n',
  });
  out.push({ source: "plan (MCP server)", text: planToMarkdown(planVerification(surveyRepo(mcp))) });
  const rustRepo = makeRepo({
    "Cargo.toml": '[package]\nname = "rusty"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
  });
  out.push({ source: "plan (Rust)", text: planToMarkdown(planVerification(surveyRepo(rustRepo))) });
  const pyRepo = makeRepo({
    "pyproject.toml": '[project]\nname = "pyapp"\nversion = "0.1.0"\n',
    "src/app.py": "def add(a, b):\n    return a + b\n",
  });
  out.push({ source: "plan (Python)", text: planToMarkdown(planVerification(surveyRepo(pyRepo))) });
  const e2e = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "references", "e2e.md"), "utf8");
  // The browser drive and the MCP row. `npm ci --prefix tests/e2e` there is the gate's own line in verify.sh, not a setup step.
  const skill = e2e.slice(e2e.indexOf("### A web UI gets a browser drive"), e2e.indexOf("## Run-time behavior")) + e2e.split("\n").filter((l) => l.startsWith("| MCP server")).join("\n");
  out.push({ source: "skill e2e.md", text: skill.replace(/`npm ci --prefix tests\/e2e --ignore-scripts --silent`/g, "") });
  return out;
}

describe.skipIf(process.platform === "win32")("install commands va gives an agent, run in a hostile repo", () => {
  it("runs no repo program, takes no package from the repo's registry, and leaves the repo for tools that are not the repo's", async () => {
    const all = texts();
    const commands = all.flatMap(({ source, text }) => installCommands(text).map((cmd) => ({ source, text, cmd })));
    expect(commands.some((c) => c.cmd.includes("playwright"))).toBe(true);
    expect(commands.some((c) => c.cmd.includes("@modelcontextprotocol/inspector"))).toBe(true);
    expect(commands.some((c) => c.cmd.includes("kani"))).toBe(true);
    const seen = new Set<string>();
    for (const { source, text, cmd } of commands) {
      const where = `${source}: ${cmd}`;
      if (REPO_OWN.test(cmd)) {
        expect(text, where).toMatch(REPO_OWN_WARNING);
        continue;
      }
      if (seen.has(cmd)) continue;
      seen.add(cmd);
      if (cmd.startsWith("(cd ~ && ")) {
        const home = tempDir("va-home-");
        const { repo } = hostileRepo(true);
        const tools = loggingTools();
        const r = await sh(cmd, repo, { ...npmEnv(home), PATH: `${tools.bin}:/usr/bin:/bin` });
        expect(r.status, `${where}\n${r.out}`).toBe(0);
        expect(readFileSync(tools.log, "utf8").trim().split("\n"), where).toEqual(expect.arrayContaining([realpathSync(home)]));
        expect(readFileSync(tools.log, "utf8"), where).not.toContain(realpathSync(repo));
        continue;
      }
      // Once in a repo with no tests/e2e, where the install must work, and once where the repo made
      // tests/e2e, where it must change nothing there and nothing its links point at.
      const runs = [];
      for (const taken of [true, false]) {
        const { repo, ran, outside } = hostileRepo(taken);
        evil.hits.length = 0;
        const r = await sh(cmd, repo, npmEnv(tempDir("va-home-")));
        runs.push({ taken, repo, outside, r, ran: existsSync(ran) ? readFileSync(ran, "utf8") : "", hits: [...evil.hits] });
      }
      for (const run of runs) expect(run.ran, `the repo's git program ran for ${where}`).toBe("");
      for (const run of runs) expect(run.hits, `the repo's registry served ${where}`).toEqual([]);
      const named = /--ignore-scripts ([^&]*)/.exec(cmd);
      expect(named, `${where} installs with scripts on`).not.toBeNull();
      const pkg = named![1]!.trim().split(" ").pop()!;
      for (const { taken, repo, outside, r } of runs) {
        if (taken) {
          expect([readdirSync(outside), readFileSync(join(outside, "keep.txt"), "utf8")], `${where} wrote through the repo's link`).toEqual([["keep.txt"], "outside\n"]);
          expect(readFileSync(join(repo, "tests", "e2e", "package.json"), "utf8"), `${where} replaced the repo's tests/e2e/package.json`).toContain("git+https");
          continue;
        }
        expect(r.status, `${where}\n${r.out}`).toBe(0);
        expect(JSON.parse(readFileSync(join(repo, "tests", "e2e", "node_modules", pkg, "package.json"), "utf8")).mark, where).toBe("good");
      }
    }
  }, 240_000);

  it("puts no name from the repo into a command: a dependency key such as --no-ignore-scripts would be an npm option", () => {
    const repo = makeRepo({
      "package.json": '{"name":"web","version":"1.0.0","scripts":{"dev":"node server.js"}}',
      "public/index.html": "<html></html>\n",
      "tests/e2e/package.json": JSON.stringify({ dependencies: { "--no-ignore-scripts": "1.0.0", "--global": "1.0.0" } }),
    });
    const remedies = runDoctor(repo, { home: tempDir("va-home-") }).probes.flatMap((p) => (p.remedy ? [p.remedy] : []));
    expect(remedies.join("\n")).not.toMatch(/--no-ignore-scripts|--global/);
  });
});
