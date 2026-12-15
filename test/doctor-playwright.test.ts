// Doctor's Playwright checks must match what the repo's Playwright does: it looks for browsers where
// Playwright looks (XDG_CACHE_HOME, PLAYWRIGHT_BROWSERS_PATH=0, a relative PLAYWRIGHT_BROWSERS_PATH), it
// passes only the revisions the repo's playwright-core/browsers.json needs, it counts playwright-core
// alone as Playwright, and a browsers path that is a file is reported, never a crash.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDoctor } from "../src/core/doctor.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const ENV = ["HOME", "XDG_CACHE_HOME", "PLAYWRIGHT_BROWSERS_PATH", "INIT_CWD", "LOCALAPPDATA"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const CORE = join(import.meta.dirname, "..", "node_modules", "playwright-core");
const REVISION = (JSON.parse(readFileSync(join(CORE, "browsers.json"), "utf8")) as { browsers: { name: string; revision: string }[] }).browsers.find((b) => b.name === "chromium")!.revision;

/** A repo with playwright-core installed, and with the playwright package too unless `coreOnly`. */
function repoWithPlaywright(coreOnly = false): string {
  const repo = makeRepo({ "package.json": '{"name":"app","version":"1.0.0"}\n' });
  const core = join(repo, "node_modules", "playwright-core");
  mkdirSync(core, { recursive: true });
  for (const f of ["browsers.json", "package.json"]) copyFileSync(join(CORE, f), join(core, f));
  mkdirSync(join(repo, "node_modules", ".bin"));
  writeFileSync(join(repo, "node_modules", ".bin", "playwright-core"), "");
  if (!coreOnly) {
    mkdirSync(join(repo, "node_modules", "playwright"));
    writeFileSync(join(repo, "node_modules", "playwright", "package.json"), '{"name":"playwright","version":"1.65.1"}\n');
    writeFileSync(join(repo, "node_modules", ".bin", "playwright"), "");
  }
  return repo;
}

/** A browser folder as Playwright installs it, with its INSTALLATION_COMPLETE marker unless `partial`. */
function browser(registry: string, folder: string, partial = false): void {
  mkdirSync(join(registry, folder), { recursive: true });
  if (!partial) writeFileSync(join(registry, folder, "INSTALLATION_COMPLETE"), "");
}

/** Where Playwright keeps browsers for this home with no variables set. */
const registryIn = (home: string): string => (process.platform === "darwin" ? join(home, "Library", "Caches", "ms-playwright") : join(home, ".cache", "ms-playwright"));
const probes = (repo: string, home: string) => Object.fromEntries(runDoctor(repo, { home }).probes.map((p) => [p.id, p]));

describe.skipIf(process.platform === "win32")("doctor's Playwright browsers check", () => {
  it("fails for browsers of another revision than the repo's Playwright needs, and says which it needs", () => {
    const repo = repoWithPlaywright();
    const home = tempDir("va-pw-home-");
    browser(registryIn(home), "chromium-1140");
    browser(registryIn(home), "chromium_headless_shell-1140");
    const p = probes(repo, home)["playwright-browsers"]!;
    expect(p.ok).toBe(false);
    expect(p.detail).toContain(`chromium-${REVISION}`);
    expect(p.remedy).toBe("node node_modules/playwright/cli.js install chromium");
  });

  it("passes for the revision the repo's Playwright needs, once its install finished", () => {
    const repo = repoWithPlaywright();
    const home = tempDir("va-pw-home-");
    browser(registryIn(home), `chromium-${REVISION}`, true);
    expect(probes(repo, home)["playwright-browsers"]!.ok).toBe(false);
    browser(registryIn(home), `chromium-${REVISION}`);
    expect(probes(repo, home)["playwright-browsers"]).toMatchObject({ ok: true, detail: expect.stringContaining(`chromium-${REVISION}`) });
  });

  it.skipIf(process.platform !== "linux")("looks in XDG_CACHE_HOME on the real home, as Playwright does on Linux", () => {
    const repo = repoWithPlaywright();
    const home = tempDir("va-pw-home-");
    const xdg = tempDir("va-pw-xdg-");
    browser(join(xdg, "ms-playwright"), `chromium-${REVISION}`);
    process.env.HOME = home;
    process.env.XDG_CACHE_HOME = xdg;
    expect(probes(repo, home)["playwright-browsers"]).toMatchObject({ ok: true });
    // A stand-in home ignores it.
    expect(probes(repo, tempDir("va-pw-stand-in-"))["playwright-browsers"]!.ok).toBe(false);
  });

  it("reads PLAYWRIGHT_BROWSERS_PATH=0 as the folder inside the repo's playwright-core, and a relative path from the repo", () => {
    const repo = repoWithPlaywright();
    const home = tempDir("va-pw-home-");
    process.env.PLAYWRIGHT_BROWSERS_PATH = "0";
    browser(join(repo, "node_modules", "playwright-core", ".local-browsers"), `chromium-${REVISION}`);
    expect(probes(repo, home)["playwright-browsers"]).toMatchObject({ ok: true });
    process.env.PLAYWRIGHT_BROWSERS_PATH = "browsers";
    browser(join(repo, "browsers"), `chromium-${REVISION}`);
    expect(probes(repo, home)["playwright-browsers"]).toMatchObject({ ok: true, detail: expect.stringContaining(join(repo, "browsers")) });
  });

  it("resolves a relative PLAYWRIGHT_BROWSERS_PATH from INIT_CWD when npm set it, as Playwright does", () => {
    const repo = repoWithPlaywright();
    const root = tempDir("va-pw-workspace-");
    process.env.PLAYWRIGHT_BROWSERS_PATH = "browsers";
    process.env.INIT_CWD = root;
    browser(join(root, "browsers"), `chromium-${REVISION}`);
    expect(probes(repo, tempDir("va-pw-home-"))["playwright-browsers"]).toMatchObject({ ok: true, detail: expect.stringContaining(join(root, "browsers")) });
  });

  it("reports a browsers path that is a file, and still prints the rest of the report", () => {
    const repo = repoWithPlaywright();
    const file = join(tempDir("va-pw-file-"), "f");
    writeFileSync(file, "");
    process.env.PLAYWRIGHT_BROWSERS_PATH = file;
    const p = probes(repo, tempDir("va-pw-home-"));
    expect(p["playwright-browsers"]).toMatchObject({ ok: false, detail: expect.stringContaining(`${file} is not a folder`) });
    expect(p.git).toBeDefined();
  });
});

describe.skipIf(process.platform === "win32")("doctor's Playwright check in a repo with only playwright-core", () => {
  it("counts playwright-core as Playwright, and names its own install command", () => {
    const repo = repoWithPlaywright(true);
    const p = probes(repo, tempDir("va-pw-home-"));
    expect(p.playwright).toMatchObject({ ok: true, detail: expect.stringContaining("playwright-core") });
    expect(p["playwright-browsers"]!.remedy).toBe("node node_modules/playwright-core/cli.js install chromium");
  });

  it("uses the playwright-core the test runner loads, over another one installed beside it", () => {
    const repo = makeRepo({ "package.json": '{"name":"app","version":"1.0.0"}\n' });
    const browsers = (revision: string) => JSON.stringify({ browsers: [{ name: "chromium", revision, installByDefault: true }] });
    const root = join(repo, "node_modules", "playwright-core");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"playwright-core","version":"1.40.0"}\n');
    writeFileSync(join(root, "browsers.json"), browsers("1111"));
    const runner = join(repo, "node_modules", "@playwright", "test");
    const nested = join(runner, "node_modules", "playwright-core");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(runner, "package.json"), '{"name":"@playwright/test","version":"1.65.1"}\n');
    writeFileSync(join(nested, "package.json"), '{"name":"playwright-core","version":"1.65.1"}\n');
    writeFileSync(join(nested, "browsers.json"), browsers("2222"));
    const home = tempDir("va-pw-home-");
    browser(registryIn(home), "chromium-2222");
    expect(probes(repo, home)["playwright-browsers"]).toMatchObject({ ok: true, detail: expect.stringContaining("chromium-2222") });
  });

  it("finds playwright-core where pnpm keeps it, through the link in node_modules", () => {
    const repo = makeRepo({ "package.json": '{"name":"app","version":"1.0.0"}\n' });
    const store = join(repo, "node_modules", ".pnpm", "playwright-core@1.65.1", "node_modules", "playwright-core");
    mkdirSync(store, { recursive: true });
    for (const f of ["browsers.json", "package.json"]) copyFileSync(join(CORE, f), join(store, f));
    symlinkSync(store, join(repo, "node_modules", "playwright-core"));
    const home = tempDir("va-pw-home-");
    browser(registryIn(home), "chromium-1140");
    expect(probes(repo, home)["playwright-browsers"]!.detail).toContain(`chromium-${REVISION}`);
  });
});

// The skill installs Playwright in tests/e2e, apart from the product's dependencies, from the public
// registry with scripts off. npx or npm init run in the repo read its .npmrc, which can choose the code
// that runs, so no remedy names them.
describe.skipIf(process.platform === "win32")("doctor in a repo set up the way the skill says", () => {
  function repoWithE2ePlaywright(): string {
    const repo = makeRepo({ "package.json": '{"name":"shop","version":"1.0.0"}\n', ".gitignore": "node_modules/\n" });
    const modules = join(repo, "tests", "e2e", "node_modules");
    const core = join(modules, "playwright-core");
    mkdirSync(core, { recursive: true });
    for (const f of ["browsers.json", "package.json"]) copyFileSync(join(CORE, f), join(core, f));
    mkdirSync(join(modules, "playwright"));
    writeFileSync(join(modules, "playwright", "package.json"), '{"name":"playwright","version":"1.65.1","bin":{"playwright":"cli.js"}}\n');
    return repo;
  }

  it("finds the Playwright in tests/e2e, and installs its browsers by path", () => {
    const repo = repoWithE2ePlaywright();
    const p = probes(repo, tempDir("va-pw-home-"));
    expect(p.playwright).toMatchObject({ ok: true, detail: join(repo, "tests", "e2e", "node_modules", "playwright") });
    expect(p["playwright-browsers"]).toMatchObject({ ok: false, remedy: "node tests/e2e/node_modules/playwright/cli.js install chromium" });
  });

  it("names no npx or npm init command in repo tool probes, with or without Playwright", () => {
    for (const repo of [makeRepo({ "package.json": '{"name":"shop","version":"1.0.0"}\n' }), repoWithE2ePlaywright()]) {
      const report = runDoctor(repo, { home: tempDir("va-pw-home-") });
      const repoRemedies = report.probes.filter((x) => x.id !== "cli").flatMap((x) => (x.remedy ? [x.remedy] : []));
      expect(repoRemedies.filter((r) => /\bnpx\b|\bnpm init\b/.test(r))).toEqual([]);
      const cliRemedy = report.probes.find((x) => x.id === "cli")?.remedy;
      if (cliRemedy && /\bnpx\b/.test(cliRemedy)) {
        expect(cliRemedy).toMatch(/from your home folder/i);
        expect(cliRemedy).not.toMatch(/\bnpm init\b/);
      }
    }
    const bare = probes(makeRepo({ "package.json": '{"name":"shop","version":"1.0.0"}\n' }), tempDir("va-pw-home-"));
    expect(bare.playwright!.remedy).toBe('For a web app, install Playwright in its own folder. This installs it in a new temp folder, where no file in the repo can choose the package or run code, then copies it into a new tests/e2e: T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts playwright && mkdir -p tests && mkdir tests/e2e && cp -R "$T"/. tests/e2e/');
    expect(bare["playwright-browsers"]!.remedy).toBe("Install Playwright first, then: node tests/e2e/node_modules/playwright/cli.js install chromium");
  });
});
