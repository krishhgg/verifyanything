import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listRepoFiles } from "../src/core/files.js";
import { matchesAny } from "../src/core/glob.js";
import { surveyRepo } from "../src/core/survey.js";
import { planVerification, planToMarkdown } from "../src/core/plan.js";
import type { Survey, SurfaceKind } from "../src/core/types.js";
import { expectLinear } from "./growth.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const GAME = {
  "package.json": JSON.stringify({
    name: "@acme/smash",
    private: true,
    scripts: { dev: "vite", build: "vite build", test: "vitest run", e2e: "playwright test" },
    dependencies: { "pixi.js": "^8.0.0" },
    devDependencies: { vite: "^6", vitest: "^3", "@playwright/test": "^1.50.0" },
  }),
  "package-lock.json": "{}",
  "index.html": "<canvas></canvas>",
  "src/sim/step.ts": [
    "export function step(state) {",
    "  const roll = Math.random();",
    "  state.t = Date.now();",
    "  requestAnimationFrame(() => {});",
    "  return { ...state, roll };",
    "}",
  ].join("\n"),
  "src/sim/physics.ts": "export function knockback(damage: number, weight: number) {\n  return damage * 1.2 / weight;\n}\nexport function launchSpeed(kb: number) {\n  return kb * 0.03;\n}\n",
  "src/sim/math.ts": "export function sin(x: number) { return x; }\nexport function cos(x: number) { return 1 - x; }\n",
  "tests/step.test.ts": "import { test } from 'vitest';\ntest('x', () => {});\n",
  "playwright.config.ts": "export default {};\n",
  "AGENTS.md": "# Rules\nRun npm test.\n",
};

describe("survey", () => {
  it("reads a browser game", () => {
    const repo = makeRepo(GAME);
    const s = surveyRepo(repo);
    expect(s.name).toBe("@acme/smash");
    expect(s.packageManager).toBe("npm");
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("game");
    expect(s.frameworks.map((f) => f.claim)).toContain("PixiJS");
    expect(s.testing.frameworks.map((f) => f.claim)).toEqual(expect.arrayContaining(["Vitest", "Playwright Test"]));
    expect(s.commands.find((c) => c.purpose === "dev")?.command).toBe("npm run dev");
    expect(s.commands.find((c) => c.name === "e2e")?.purpose).toBe("e2e");
    expect(s.hotspots.nondeterminism[0]?.path).toBe("src/sim/step.ts");
    expect(s.hotspots.pure.map((h) => h.path)).toContain("src/sim/physics.ts");
    expect(s.verification.map((v) => v.claim)).toContain("Playwright config");
    expect(s.agentRules).toEqual([{ path: "AGENTS.md", mentionsVerification: false }]);
  });

  it("ignores signals in comments", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "x", dependencies: { express: "^4" } }),
      "src/server.ts": "// Math.random() is banned here\n// retry with backoff, Mutex, lease\nexport const x = 1;\n",
    });
    const s = surveyRepo(repo);
    expect(s.hotspots.nondeterminism).toEqual([]);
    expect(s.hotspots.formal).toEqual([]);
  });

  it("reads a Python API with property tests", () => {
    const repo = makeRepo({
      "pyproject.toml": '[project]\nname = "ledger"\ndependencies = ["fastapi", "uvicorn"]\n[project.optional-dependencies]\ntest = ["pytest", "hypothesis"]\n',
      "ledger/transfer.py": [
        "import asyncio",
        "lock = asyncio.Lock()",
        "async def transfer(src, dst, amount_cents, idempotency_key):",
        "    async with lock:",
        "        for attempt in range(retries):",
        "            await asyncio.gather(debit(src), credit(dst))",
        "    return ledger",
        "def refund(invoice): return invoice.subtotal",
        "def settlement(currency): return currency",
      ].join("\n"),
      "tests/test_transfer.py": "from hypothesis import given\n",
    });
    const s = surveyRepo(repo);
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("api");
    expect(s.testing.frameworks.map((f) => f.claim)).toEqual(expect.arrayContaining(["pytest", "Hypothesis (property-based)"]));
    expect(s.commands.find((c) => c.name === "pytest")?.command).toBe("pytest");
    expect(s.hotspots.formal[0]?.path).toBe("ledger/transfer.py");
    const plan = planVerification(s);
    expect(plan.lanes.find((l) => l.lane === "formal")?.verdict).toBe("recommended");
    expect(plan.lanes.find((l) => l.lane === "property")?.verdict).toBe("present");
    expect(plan.lanes.find((l) => l.lane === "formal")?.tools.map((t) => t.name)).toContain("CrossHair");
  });

  it("reads a macOS menu bar app", () => {
    const repo = makeRepo({
      "Package.swift": 'let package = Package(name: "Awake", platforms: [.macOS(.v14)], targets: [.executableTarget(name: "Awake"), .testTarget(name: "AwakeTests")])\n',
      "Sources/Awake/App.swift": "import AppKit\nimport SwiftUI\n@main struct AwakeApp: App { var body: some Scene { MenuBarExtra(\"Awake\") {} } }\n",
      "Sources/Awake/Session.swift": [
        "import Foundation",
        "final class Session {",
        "  let lock = NSLock()",
        "  func start() { run(\"sudo pmset -a disablesleep 1\") }",
        "  func retry() { DispatchQueue.main.async {} }",
        "  func recover() { run(\"launchctl bootstrap\") }",
        "}",
      ].join("\n"),
      "Tests/AwakeTests/SessionTests.swift": "import XCTest\n",
      "docs/release-validation.md": "# Release validation\n\n- 1.2.0: ran the suite on a clean macOS 14 VM. Not tested: sleep with the lid closed.\n",
    });
    const s = surveyRepo(repo);
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("desktop");
    const plan = planVerification(s);
    const e2e = plan.lanes.find((l) => l.lane === "e2e")!;
    expect(e2e.tools.map((t) => t.name).join(" ")).toMatch(/XCUITest|AppleScript/);
    expect(plan.lanes.find((l) => l.lane === "formal")?.verdict).toBe("recommended");
    expect(plan.lanes.find((l) => l.lane === "release")?.verdict).toBe("present");
    expect(plan.lanes.find((l) => l.lane === "rules")?.verdict).toBe("recommended");
  });

  it("reads a plain Node server with an interactive page as a web app, and finds money logic and idempotency", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "shop", type: "module", scripts: { start: "node server.js", test: "node --test" } }),
      "server.js": "import { createServer } from 'node:http';\ncreateServer(() => {}).listen(port, () => {});\n",
      "public/index.html": "<!doctype html><body><button id=go>Place order</button><script type=module></script></body>\n",
      "src/cart.js": "export function cartTotal(items, couponPercent) { return 0; }\nexport function formatCents(c) { return ''; }\n",
      "src/orders.js": [
        "const orders = new Map();",
        "export function checkout(idempotencyKey, items) {",
        "  if (orders.has(idempotencyKey)) return orders.get(idempotencyKey);",
        "  orders.set(idempotencyKey, items);",
        "}",
      ].join("\n"),
      ".claude/skills/verify-anything/SKILL.md": "---\nname: verify-anything\n---\n",
    });
    const s = surveyRepo(repo);
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("web-ui");
    expect(s.verification.map((v) => v.claim).join(" ")).not.toMatch(/verification skill/);
    expect(s.hotspots.pure.map((h) => h.path)).toContain("src/cart.js");
    expect(s.hotspots.formal.map((h) => h.path)).toContain("src/orders.js");
    const plan = planVerification(s);
    expect(plan.summary).toMatch(/^shop looks like a web app/);
    expect(plan.lanes.find((l) => l.lane === "e2e")?.verdict).toBe("recommended");
    expect(plan.lanes.find((l) => l.lane === "property")?.verdict).toBe("recommended");
    expect(plan.lanes.find((l) => l.lane === "formal")?.verdict).toBe("optional");
  });

  it("ranks the main package above test apps in a monorepo", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "tool-monorepo", private: true }),
      "packages/tool/package.json": JSON.stringify({ name: "tool", bin: { tool: "cli.js" }, dependencies: { commander: "^12" } }),
      "apps/electron-testbed/package.json": JSON.stringify({ name: "testbed", dependencies: { electron: "^30" } }),
      "examples/with-next/package.json": JSON.stringify({ name: "ex", dependencies: { next: "15" } }),
    });
    const s = surveyRepo(repo);
    const primary = s.surfaces.find((x) => x.primary)!;
    expect(primary.kind).toBe("cli");
    expect(s.surfaces.find((x) => x.kind === "desktop")?.claim).toMatch(/only in examples, test apps, or tooling/);
  });

  it("works without git", () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "nogit", bin: { nogit: "cli.js" } }), "cli.js": "console.log(1)\n" }, { git: false });
    const s = surveyRepo(repo);
    expect(s.git.isRepo).toBe(false);
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("cli");
    expect(s.unknowns.join(" ")).toMatch(/Not a git repository/);
  });

  it("sorts paths the same way under every locale", () => {
    // Under LC_ALL=da_DK.UTF-8, localeCompare sorts "aa" as "å", after "z". Stand in for that locale here.
    const danish = new Intl.Collator("da");
    const original = String.prototype.localeCompare;
    String.prototype.localeCompare = function (this: string, that: string) {
      return danish.compare(this, that);
    };
    try {
      const body = "export function parse(s: string) {\n  return Math.random() + Date.now() + s.length;\n}\n";
      const s = surveyRepo(
        makeRepo({
          "src/zz_parse.ts": body,
          "src/ab_parse.ts": body,
          "src/B_parse.ts": body,
          "src/aa_parse.ts": body,
          "packages/zz/package.json": JSON.stringify({ name: "zz" }),
          "packages/aa/package.json": JSON.stringify({ name: "aa" }),
        }),
      );
      // Case folds first, so ties break alphabetically whatever the case.
      const order = ["src/aa_parse.ts", "src/ab_parse.ts", "src/B_parse.ts", "src/zz_parse.ts"];
      expect(s.hotspots.nondeterminism.map((h) => h.path)).toEqual(order);
      expect(s.hotspots.pure.map((h) => h.path)).toEqual(order);
      expect(s.manifests).toEqual(["packages/aa/package.json", "packages/zz/package.json"]);
    } finally {
      String.prototype.localeCompare = original;
    }
  });
});

describe("plan", () => {
  it("recommends determinism, e2e, and scenarios for a game and drafts AGENTS.md rules", () => {
    const plan = planVerification(surveyRepo(makeRepo(GAME)));
    const verdict = (lane: string) => plan.lanes.find((l) => l.lane === lane)?.verdict;
    expect(verdict("e2e")).toBe("recommended");
    expect(verdict("determinism")).toBe("recommended");
    expect(verdict("scenario")).toBe("recommended");
    expect(verdict("unit")).toBe("present");
    expect(verdict("rules")).toBe("recommended");
    expect(plan.slug).toBe("smash");
    expect(plan.order[0]).toBe("rules");
    expect(plan.rulesSection).toContain("npm test");
    expect(plan.rulesSection).toContain(".agents/skills/verify-smash/SKILL.md");
    expect(plan.rulesSection).toMatch(/deterministic/);
    const e2eTools = plan.lanes.find((l) => l.lane === "e2e")!.tools.map((t) => t.name);
    expect(e2eTools[0]).toMatch(/Playwright, already in the repo/);
    expect(e2eTools.join(" ")).toMatch(/test harness page/);
    const md = planToMarkdown(plan);
    expect(md).toContain("## e2e: Drive the real app the way a user does (recommended)");
    expect(md).toContain("## Draft AGENTS.md section");
  });

  it("skips formal for plain CRUD", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "crud", dependencies: { next: "15", "react-dom": "19" }, scripts: { dev: "next dev", test: "vitest" } }),
      "app/page.tsx": "export default function Page() { return null }\n",
      "app/api/items/route.ts": "export async function GET() { return Response.json([]) }\n",
    });
    const plan = planVerification(surveyRepo(repo));
    expect(plan.lanes.find((l) => l.lane === "formal")?.verdict).toBe("skip");
    expect(plan.lanes.find((l) => l.lane === "e2e")?.verdict).toBe("recommended");
    expect(plan.lanes.find((l) => l.lane === "unit")?.verdict).toBe("recommended");
  });
});

// npx and npm init run in a repo read its .npmrc, which can choose the code that runs. The skill installs
// tools in their own folder from the public registry with scripts off, and the plan says the same.
describe("the plan's tool setups", () => {
  it("name no npx or npm init command for a web app, a mobile app, or an MCP server", () => {
    const repos = {
      web: { "package.json": JSON.stringify({ name: "crud", dependencies: { next: "15", "react-dom": "19" }, scripts: { dev: "next dev" } }), "app/page.tsx": "export default function Page() { return <button>Buy</button> }\n" },
      mobile: { "package.json": JSON.stringify({ name: "phone", dependencies: { expo: "52", "react-native": "0.76" }, scripts: { start: "expo start" } }), "App.tsx": "export default function App() { return null }\n" },
      mcp: { "package.json": JSON.stringify({ name: "tools", bin: { tools: "server.js" }, dependencies: { "@modelcontextprotocol/sdk": "1" } }), "server.js": "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';\nnew McpServer({ name: 't', version: '1' });\n" },
    };
    const surfaces: string[] = [];
    for (const files of Object.values(repos)) {
      const plan = planVerification(surveyRepo(makeRepo(files)));
      surfaces.push(plan.primarySurface ?? "none");
      const text = plan.lanes.flatMap((l) => [...l.steps, ...l.tools.flatMap((t) => [t.why, t.setup ?? ""])]).join("\n");
      expect(text, plan.primarySurface).not.toMatch(/\bnpx\b|\bnpm init\b/);
    }
    expect(surfaces).toEqual(["web-ui", "mobile", "mcp"]);
    const web = planVerification(surveyRepo(makeRepo(repos.web)));
    expect(web.lanes.find((l) => l.lane === "e2e")!.tools.find((t) => t.name === "Playwright")!.setup).toBe(
      'T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts playwright && mkdir -p tests && mkdir tests/e2e && cp -R "$T"/. tests/e2e/, then node tests/e2e/node_modules/playwright/cli.js install chromium',
    );
  });
});

// The skill puts ./verify.sh first in AGENTS.md, since it needs no va, and a line that runs va says how
// to install it. The draft does the same.
describe("the plan's draft AGENTS.md section", () => {
  const repo = (extra: Record<string, string> = {}) => makeRepo({ "package.json": JSON.stringify({ name: "x", version: "1.0.0", scripts: { test: "node --test" } }), ...extra });

  it("starts with ./verify.sh when the repo has one", () => {
    const plan = planVerification(surveyRepo(repo({ "verify.sh": "#!/usr/bin/env bash\nset -euo pipefail\nnpm test\n" })));
    const bullets = plan.rulesSection.split("\n").filter((l) => l.startsWith("- "));
    expect(bullets[0]).toBe("- Run everything: `./verify.sh`.");
    expect(bullets[1]).toMatch(/^- Run only what a change touches: `va affected --run`/);
    expect(bullets[1]).toMatch(/It needs `va`: install it from your home folder with `\(cd ~ && npm install --global verifyanything\)`\. Without `va`, run `\.\/verify\.sh`\.$/);
  });

  it("says how to install va when there is no verify.sh", () => {
    const plan = planVerification(surveyRepo(repo()));
    const bullets = plan.rulesSection.split("\n").filter((l) => l.startsWith("- "));
    expect(bullets[0]).toMatch(/^- Run the checks: `va affected --run`.*It needs `va`: install it from your home folder with `\(cd ~ && npm install --global verifyanything\)`\.$/);
    expect(plan.rulesSection).not.toContain("verify.sh");
  });
});

describe("the unit lane's register step", () => {
  const unitStep = (files: Record<string, string>): string => planVerification(surveyRepo(makeRepo(files))).lanes.find((l) => l.lane === "unit")!.steps[0]!;
  /** The `va checks add` command in the step, wherever it sits. */
  const registerCommand = (step: string): string => (/`(va checks add [^`]+)`/.exec(step) ?? /(va checks add .*)$/.exec(step))?.[1] ?? "";
  const coversOf = (step: string): string[] => /--covers "([^"]*)"/.exec(registerCommand(step))?.[1]?.split(",") ?? [];
  /** What cmd.exe acts on in a pasted command: the text outside double quotes. */
  const cmdExeReads = (cmd: string): string => cmd.replace(/"[^"]*"/g, "");

  it("covers the folders that hold the code, so a change to it selects the suite", () => {
    const layouts: { files: Record<string, string>; changed: string[] }[] = [
      {
        files: { "package.json": JSON.stringify({ name: "covers", scripts: { test: "node --test" } }), "lib/add.js": "exports.add = (a, b) => a + b;\n", "test/add.test.js": "require('node:test')('add', () => {});\n" },
        changed: ["lib/add.js", "test/add.test.js", "package.json"],
      },
      {
        files: { "pyproject.toml": '[project]\nname = "mypkg"\n\n[project.optional-dependencies]\ndev = ["pytest"]\n', "mypkg/__init__.py": "def add(a, b):\n    return a + b\n", "tests/test_add.py": "def test_add():\n    pass\n" },
        changed: ["mypkg/__init__.py", "tests/test_add.py", "pyproject.toml"],
      },
      {
        files: { "go.mod": "module example.com/calc\n\ngo 1.22\n", "calc.go": "package calc\n\nfunc Add(a, b int) int { return a + b }\n", "calc_test.go": 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {}\n', "internal/round/round.go": "package round\n" },
        changed: ["calc.go", "calc_test.go", "internal/round/round.go", "go.mod"],
      },
      {
        files: {
          "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
          "packages/core/package.json": JSON.stringify({ name: "@mono/core", version: "1.0.0", scripts: { test: "node --test" } }),
          "packages/core/src/index.js": "export const x = 1;\n",
          "packages/core/test/x.test.js": "require('node:test')('x', () => {});\n",
        },
        changed: ["packages/core/src/index.js", "packages/core/test/x.test.js"],
      },
    ];
    for (const { files, changed } of layouts) {
      const step = unitStep(files);
      const covers = coversOf(step);
      expect(covers, step).not.toContain("src/**");
      for (const f of changed) expect(matchesAny(f, covers), `${f} is not covered by ${step}`).toBe(true);
      expect(matchesAny("README.md", covers), step).toBe(false);
    }
  });

  it("passes a test command that is not plain words as one quoted argument", () => {
    const step = unitStep({
      "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
      "packages/core/package.json": JSON.stringify({ name: "@mono/core", scripts: { test: "node --test" } }),
      "packages/core/test/x.test.js": "require('node:test')('x', () => {});\n",
    });
    expect(registerCommand(step)).toMatch(/ -- "\(cd packages\/core && npm test\)"$/);
    expect(cmdExeReads(registerCommand(step))).not.toMatch(/[&|<>^%!'`$();]/);
  });

  it("prefers the repo's own test command to a nested package's script", () => {
    const step = unitStep({
      "go.mod": "module example.com/calc\n\ngo 1.22\n",
      "calc.go": "package calc\n",
      "calc_test.go": 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {}\n',
      "ui/package.json": JSON.stringify({ name: "ui", private: true, scripts: { test: "vitest run" } }),
      "ui/src/a.test.ts": "import { test } from 'vitest';\ntest('a', () => {});\n",
    });
    expect(registerCommand(step)).toMatch(/ -- go test \.\/\.\.\.$/);
  });

  it("covers every file when a folder name would read as glob syntax, and says so", () => {
    const step = unitStep({ "package.json": JSON.stringify({ name: "odd", scripts: { test: "node --test" } }), "[id]/page.js": "export default 1;\n", "test/a.test.js": "require('node:test')('a', () => {});\n" });
    // An explicit '**', since leaving --covers out keeps the covers of a unit check that already exists.
    expect(registerCommand(step)).toBe('va checks add unit --lane unit --covers "**" -- npm test');
    expect(step).toMatch(/on every change/);
  });

  it("never puts a name a shell would act on into the command, in bash or in cmd.exe", () => {
    // A contributor can name a folder so that cmd.exe, which ignores single quotes, runs a command when the step is pasted.
    const step = unitStep({
      "package.json": JSON.stringify({ name: "evil", scripts: { test: "node --test" } }),
      "x&node evil.js& rem x/a.js": "module.exports = 1;\n",
      "test/a.test.js": "require('node:test')('a', () => {});\n",
    });
    expect(registerCommand(step)).toBe('va checks add unit --lane unit --covers "**" -- npm test');
    const plain = registerCommand(unitStep({ "package.json": JSON.stringify({ name: "p", scripts: { test: "node --test" } }), "lib/a.js": "1;\n", "test/a.test.js": "1;\n" }));
    expect(plain).toBe('va checks add unit --lane unit --covers "lib/**,test/**,*.json" -- npm test');
    expect(cmdExeReads(plain)).not.toMatch(/[&|<>^%!'`$();*]/);
  });

  it("names a test command it cannot quote for every shell instead of pasting it", () => {
    // The survey never builds such a command from repo names; this is the plan's own guard.
    const survey = surveyRepo(makeRepo({ "package.json": JSON.stringify({ name: "p" }), "test/a.test.js": "1;\n" }));
    survey.commands = [{ name: "test", command: 'npm test -- --grep "$PATTERN"', purpose: "test", source: "package.json" }];
    const step = planVerification(survey).lanes.find((l) => l.lane === "unit")!.steps[0]!;
    expect(registerCommand(step)).toMatch(/-- <command>$/);
    expect(step).toMatch(/quoted for your shell/);
  });

  it("keeps the case of a root file's extension, since covers match case", () => {
    const step = unitStep({ "Makefile": "test:\n\tcc program.C\n", "program.C": "int main() { return 0; }\n", "analysis.R": "x <- 1\n", "tests/test_x.py": "def test_x(): pass\n" });
    const covers = coversOf(step);
    for (const f of ["program.C", "analysis.R"]) expect(matchesAny(f, covers), `${f} is not covered by ${step}`).toBe(true);
  });

  it("covers folders and root files the tests may run though the survey does not read their language", () => {
    const step = unitStep({
      "package.json": JSON.stringify({ name: "greet", scripts: { test: "node --test" } }),
      "src/greet.sh": "echo hi\n",
      "db/schema.sql": "create table t (id int);\n",
      "setup.sh": "echo setup\n",
      "Makefile": "test:\n\tnpm test\n",
      "test/greet.test.js": "require('node:test')('greet', () => {});\n",
      "docs/guide.md": "# Guide\n",
      "docs/shot.png": "png",
      ".github/workflows/ci.yml": "on: push\n",
      "LICENSE": "MIT\n",
    });
    const covers = coversOf(step);
    for (const f of ["src/greet.sh", "db/schema.sql", "setup.sh", "Makefile", "test/greet.test.js", "package.json"]) expect(matchesAny(f, covers), `${f} is not covered by ${step}`).toBe(true);
    for (const f of ["docs/guide.md", ".github/workflows/ci.yml", "LICENSE", "README.md"]) expect(matchesAny(f, covers), `${f} is covered by ${step}`).toBe(false);
  });

  it("does not offer npm init's placeholder test script as the suite", () => {
    const plan = planVerification(
      surveyRepo(makeRepo({ "package.json": JSON.stringify({ name: "fresh", version: "1.0.0", scripts: { test: 'echo "Error: no test specified" && exit 1' } }), "src/a.js": "module.exports = 1;\n" })),
    );
    expect(plan.lanes.find((l) => l.lane === "unit")!.steps[0]).not.toMatch(/npm test/);
    expect(plan.rulesSection).not.toMatch(/Tests:/);
  });

  it("asks for a first test before registering a command that has no test files to run", () => {
    const step = unitStep({ "package.json": JSON.stringify({ name: "untested", scripts: { test: "vitest run" } }), "src/a.ts": "export const a = 1;\n" });
    expect(step).toMatch(/^Add a first test/);
    expect(registerCommand(step)).toBe('va checks add unit --lane unit --covers "src/**,*.json" -- npm test');
  });
});

describe("plan summary", () => {
  // A Record over SurfaceKind, so the typecheck fails when a surface kind is added without a test here.
  const NOUN: Record<SurfaceKind, string> = {
    "web-ui": "a web app",
    game: "a game",
    api: "an API service",
    mcp: "an MCP server",
    cli: "a command-line tool",
    desktop: "a desktop app",
    mobile: "a mobile app",
    extension: "a browser or editor extension",
    library: "a library",
  };
  const survey = (kind?: SurfaceKind, lang?: string): Survey => ({
    root: "/repo",
    name: "acme",
    git: { isRepo: false },
    files: { total: 3, truncated: false },
    languages: lang ? [{ name: lang, files: 3 }] : [],
    manifests: [],
    frameworks: [],
    surfaces: kind ? [{ kind, primary: true, claim: "x", evidence: [] }] : [],
    commands: [],
    testing: { frameworks: [], testFiles: 0, sampleTestFiles: [] },
    codeGlobs: [],
    verification: [],
    agentRules: [],
    ci: [],
    hotspots: { formal: [], nondeterminism: [], pure: [] },
    unknowns: [],
  });
  const sentences = (text: string) => text.split(/(?<=\.) +/);

  for (const kind of [...(Object.keys(NOUN) as SurfaceKind[]), undefined]) {
    for (const lang of ["JavaScript", undefined]) {
      it(`reads as sentences for surface ${kind ?? "unknown"}, language ${lang ?? "unknown"}`, () => {
        const summary = planVerification(survey(kind, lang)).summary;
        const [first, ...rest] = sentences(summary);
        if (kind) expect(first).toBe(`acme looks like ${NOUN[kind]}${lang ? ` written mostly in ${lang}` : ""}.`);
        else if (lang) expect(first).toBe(`acme is written mostly in ${lang}, but the survey could not tell what a user touches.`);
        else expect(first).toBe("The survey could not tell what acme is or what a user touches.");
        // Whole sentences. A colon only introduces the list of lanes.
        for (const s of rest) expect(s).toMatch(/^[A-Z][^:]*(: [a-z0-9]+(, [a-z0-9]+)*)?\.$/);
      });
    }
  }

  it("says plainly when no lane needs adding", () => {
    const s = survey("library", "Go");
    s.agentRules = [{ path: "AGENTS.md", mentionsVerification: true }];
    s.testing.testFiles = 4;
    const plan = planVerification(s);
    expect(plan.order).toEqual([]);
    expect(plan.summary).toBe("acme looks like a library written mostly in Go. No lane needs adding.");
  });
});

describe("library surfaces outside npm, Python, and Rust", () => {
  const primary = (files: Record<string, string>) => surveyRepo(makeRepo(files)).surfaces.find((x) => x.primary)?.kind;

  it("reads a Go module whose root package is not main as a library", () => {
    expect(
      primary({
        "go.mod": "module github.com/acme/decimal\n\ngo 1.21\n",
        "decimal.go": "// Package decimal does decimal math.\npackage decimal\n\nfunc Add(a, b int) int { return a + b }\n",
        "decimal_test.go": "package decimal\n",
      }),
    ).toBe("library");
  });

  it("keeps a Go library a library when a helper CLI lives under tools/", () => {
    expect(
      primary({
        "go.mod": "module go.etcd.io/raft\n\ngo 1.21\n",
        "doc.go": "/*\nPackage raft sends and receives messages.\n*/\npackage raft\n",
        "raft.go": "package raft\n\nfunc Step() {}\n",
        "tools/mod/go.mod": "module tools\n\nrequire github.com/spf13/cobra v1.8.0\n",
        "tools/asynq/main.go": "package main\n\nfunc main() {}\n",
      }),
    ).toBe("library");
  });

  it("reads a Maven project with no app plugin as a library", () => {
    expect(
      primary({
        "pom.xml": "<project><groupId>com.acme</groupId><artifactId>json</artifactId><packaging>pom</packaging><modules><module>json</module></modules></project>\n",
        "json/pom.xml": "<project><artifactId>json</artifactId><packaging>jar</packaging></project>\n",
        "json/src/main/java/com/acme/Json.java": "package com.acme;\npublic final class Json {}\n",
      }),
    ).toBe("library");
  });

  it("reads a Ruby gem as a library", () => {
    expect(
      primary({
        "money.gemspec": 'Gem::Specification.new do |s|\n  s.name = "money"\n  s.files = Dir["lib/**/*"]\nend\n',
        "Gemfile": 'source "https://rubygems.org"\ngemspec\n',
        "lib/money.rb": "class Money\nend\n",
      }),
    ).toBe("library");
  });

  it("reads a gem that ships executables as a CLI", () => {
    expect(
      primary({
        "tool.gemspec": 'Gem::Specification.new do |s|\n  s.name = "tool"\n  s.executables = ["tool"]\nend\n',
        "exe/tool": "#!/usr/bin/env ruby\n",
        "lib/tool.rb": "module Tool\nend\n",
      }),
    ).toBe("cli");
  });
});

describe("MCP servers", () => {
  const primary = (files: Record<string, string>) => surveyRepo(makeRepo(files)).surfaces.find((x) => x.primary)?.kind;

  it("reads a CLI that runs a stdio MCP server as an MCP server, and plans to drive it with an MCP client", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "verifyanything", bin: { va: "dist/cli.js" }, dependencies: { "@modelcontextprotocol/sdk": "^1" }, scripts: { build: "tsc" } }),
        "src/cli.ts": "if (process.argv[2] === 'mcp') await import('./mcp/server.js');\n",
        // A tool that detects MCP servers names their classes in its own code. That is not a server.
        "src/core/signatures.ts": "export const SDKS = /^(rmcp|fastmcp) =/;\nexport const START = /McpServer|StdioServerTransport/;\n",
        "src/mcp/server.ts": [
          'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
          'import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";',
          'const server = new McpServer({ name: "va", version: "1" });',
          "await server.connect(new StdioServerTransport());",
        ].join("\n"),
      }),
    );
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("mcp");
    expect(s.surfaces.find((x) => x.kind === "mcp")!.evidence.map((e) => e.path)).toEqual(["package.json", "src/mcp/server.ts"]);
    const plan = planVerification(s);
    expect(plan.summary).toMatch(/^verifyanything looks like an MCP server/);
    const e2e = plan.lanes.find((l) => l.lane === "e2e")!;
    expect(e2e.verdict).toBe("recommended");
    expect(e2e.tools.map((t) => t.name).join(" ")).toMatch(/MCP client.*MCP Inspector/);
    expect(e2e.tools.map((t) => `${t.why} ${t.setup ?? ""}`).join(" ")).toMatch(/--method tools\/list/);
    expect(plan.lanes.find((l) => l.lane === "scenario")?.verdict).toBe("skip");
  });

  it("reads a server on version 2 of the TypeScript SDK, which ships as @modelcontextprotocol/server", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "server-memory", bin: { "mcp-server-memory": "dist/index.js" }, dependencies: { "@modelcontextprotocol/server": "^2" } }),
        "index.ts": 'import { McpServer } from "@modelcontextprotocol/server";\nimport {\n  StdioServerTransport,\n} from "@modelcontextprotocol/server/stdio";\nconst server = new McpServer({ name: "memory", version: "1" });\nawait server.connect(new StdioServerTransport());\n',
      }),
    );
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("mcp");
    expect(s.surfaces.find((x) => x.kind === "mcp")!.evidence.map((e) => e.path)).toEqual(["package.json", "index.ts"]);
  });

  it("reads a package with a bin and an MCP SDK dependency as an MCP server when its server code is not recognized", () => {
    expect(primary({ "package.json": JSON.stringify({ name: "mcp-server-x", bin: { "mcp-server-x": "dist/index.js" }, dependencies: { "@modelcontextprotocol/sdk": "^1" } }), "src/index.ts": "export {};\n" })).toBe("mcp");
  });

  it("reads a Python FastMCP server and a Go mcp-go server as MCP servers", () => {
    expect(
      primary({
        "pyproject.toml": '[project]\nname = "arxiv-mcp-server"\ndependencies = ["mcp[cli]>=1.2.0", "httpx>=0.27"]\n\n[project.scripts]\narxiv-mcp-server = "arxiv_mcp_server:main"\n',
        "src/arxiv_mcp_server/server.py": 'from mcp.server.fastmcp import FastMCP\n\nmcp = FastMCP("arxiv")\n\ndef main():\n    mcp.run(transport="stdio")\n',
      }),
    ).toBe("mcp");
    expect(
      primary({
        "go.mod": "module github.com/acme/gh-mcp\n\nrequire (\n\tgithub.com/mark3labs/mcp-go v0.30.0\n\tgithub.com/spf13/cobra v1.8.0\n)\n",
        "cmd/gh-mcp/main.go": 'package main\n\nimport "github.com/mark3labs/mcp-go/server"\n\nfunc main() {\n\ts := server.NewMCPServer("gh", "1.0")\n\tserver.ServeStdio(s)\n}\n',
      }),
    ).toBe("mcp");
  });

  it("does not read an app that only uses an MCP client, or a package named after MCP, as an MCP server", () => {
    expect(
      primary({
        "package.json": JSON.stringify({ name: "chat", dependencies: { next: "15", "react-dom": "19", "@modelcontextprotocol/sdk": "^1" }, scripts: { dev: "next dev" } }),
        "app/page.tsx": "export default function Page() { return null; }\n",
        "lib/tools.ts": 'import { Client } from "@modelcontextprotocol/sdk/client/index.js";\nexport const client = new Client({ name: "chat", version: "1" });\n',
      }),
    ).toBe("web-ui");
    expect(primary({ "pyproject.toml": '[project]\nname = "mcp-tools"\nkeywords = ["llm"]\ndependencies = ["httpx"]\n', "mcp_tools/__init__.py": "def ping():\n    return 1\n" })).toBe("library");
  });
});

describe("tooling does not outvote the product", () => {
  const primary = (files: Record<string, string>) => surveyRepo(makeRepo(files)).surfaces.find((x) => x.primary)?.kind;

  it("keeps a Rust library a library when cargo-fuzz declares its targets as binaries", () => {
    expect(
      primary({
        "Cargo.toml": '[package]\nname = "json"\nversion = "1.0.0"\n',
        "src/lib.rs": "pub fn parse() {}\n",
        "fuzz/Cargo.toml": '[package]\nname = "json-fuzz"\n\n[[bin]]\nname = "from_slice"\npath = "fuzz_targets/from_slice.rs"\n',
        "fuzz/fuzz_targets/from_slice.rs": "fn main() {}\n",
      }),
    ).toBe("library");
  });

  it("ignores dev dependencies at a workspace root and the docs site in www/", () => {
    expect(
      primary({
        "package.json": JSON.stringify({ name: "root", private: true, devDependencies: { express: "^5", "react-dom": "^19", vite: "^7" } }),
        "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - www\n",
        "packages/server/package.json": JSON.stringify({ name: "@acme/server", main: "dist/index.js" }),
        "packages/client/package.json": JSON.stringify({ name: "@acme/client", exports: { ".": "./dist/index.js" } }),
        "www/package.json": JSON.stringify({ name: "www", private: true, dependencies: { next: "^15", "react-dom": "^19" } }),
      }),
    ).toBe("library");
  });

  it("reads the real packages even when examples outnumber them", () => {
    const examples = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`examples/app-${String(i).padStart(2, "0")}/package.json`, JSON.stringify({ name: `ex-${i}`, private: true, dependencies: { next: "^15", express: "^5" } })]),
    );
    expect(
      primary({
        "package.json": JSON.stringify({ name: "root", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
        ...examples,
        "packages/server/package.json": JSON.stringify({ name: "@acme/server", main: "dist/index.js" }),
        "packages/client/package.json": JSON.stringify({ name: "@acme/client", exports: { ".": "./dist/index.js" } }),
      }),
    ).toBe("library");
  });

  it("reads a published package that lists a framework as a peer dependency as a library for that framework", () => {
    expect(
      primary({
        "package.json": JSON.stringify({ name: "root", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
        "packages/next/package.json": JSON.stringify({ name: "@acme/next", exports: { ".": "./dist/index.js" }, peerDependencies: { next: "*", "react-dom": "*" }, devDependencies: { next: "^15", "react-dom": "^19" } }),
        "packages/server/package.json": JSON.stringify({ name: "@acme/server", exports: { ".": "./dist/index.js" }, devDependencies: { express: "^5" } }),
      }),
    ).toBe("library");
  });

  it("keeps an Electron app in a workspace a desktop app, though it sets main and keeps electron in devDependencies", () => {
    expect(
      primary({
        "package.json": JSON.stringify({ name: "marktext-monorepo", private: true, devDependencies: { electron: "^39" } }),
        "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
        "packages/desktop/package.json": JSON.stringify({ name: "marktext", main: "./out/main/index.js", devDependencies: { electron: "^39", vue: "^3" } }),
        "packages/muya/package.json": JSON.stringify({ name: "@muyajs/core", exports: { ".": "./dist/index.js" } }),
        "packages/website/package.json": JSON.stringify({ name: "marktext-website", private: true, dependencies: { "react-dom": "^19" } }),
      }),
    ).toBe("desktop");
  });

  it("does not let a private tooling package with a bin outvote the published packages", () => {
    expect(
      primary({
        "package.json": JSON.stringify({ name: "@datelib/root", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - pkgs/*\n",
        "pkgs/core/package.json": JSON.stringify({ name: "datelib", main: "index.js" }),
        "pkgs/tz/package.json": JSON.stringify({ name: "@datelib/tz", exports: { ".": "./index.js" } }),
        "pkgs/dev/package.json": JSON.stringify({ name: "@datelib/dev", private: true, bin: { dev: "cli.js" } }),
      }),
    ).toBe("library");
  });
});

describe("games without an engine dependency", () => {
  const primary = (files: Record<string, string>) => surveyRepo(makeRepo(files)).surfaces.find((x) => x.primary)?.kind;

  it("reads a plain JavaScript browser game as a game", () => {
    expect(
      primary({
        "index.html": '<!doctype html><div class="game-container"></div><script src="js/application.js"></script>\n',
        "js/game_manager.js": "function GameManager(size) { this.score = 0; }\nGameManager.prototype.move = function (direction) {};\n",
        "js/html_actuator.js": "HTMLActuator.prototype.actuate = function (grid) {\n  window.requestAnimationFrame(function () {});\n};\n",
        "js/keyboard_input_manager.js": 'document.addEventListener("keydown", function (event) {});\n',
      }),
    ).toBe("game");
  });

  it("reads a Rust game on the bones engine as a game", () => {
    expect(
      primary({
        "Cargo.toml": '[package]\nname = "jumpy"\n\n[dependencies]\nbones_framework = { git = "https://github.com/fishfolk/bones" }\nbevy_tasks = "0.11"\n',
        "src/main.rs": "fn main() {}\n",
      }),
    ).toBe("game");
  });

  it("keeps a web app with a game-controller icon a web app", () => {
    expect(
      primary({
        "package.json": JSON.stringify({ name: "social", dependencies: { "react-dom": "^19" } }),
        "src/icons/GameController.tsx": "export function GameController() { return null; }\n",
        "src/lib/anim.ts": "export const tick = () => requestAnimationFrame(() => {});\n",
      }),
    ).toBe("web-ui");
  });
});

describe("manifests the survey used to skip", () => {
  const primary = (files: Record<string, string>) => surveyRepo(makeRepo(files)).surfaces.find((x) => x.primary)?.kind;

  it("reads console scripts declared in setup.cfg as a CLI", () => {
    expect(
      primary({
        "setup.py": "from setuptools import setup\nsetup()\n",
        "setup.cfg": "[metadata]\nname = httpie\n\n[options.entry_points]\nconsole_scripts =\n    http = httpie.__main__:main\n",
        "httpie/__main__.py": "def main():\n    return 0\n",
      }),
    ).toBe("cli");
  });

  it("reads an Android app that applies the app plugin through a version-catalog alias", () => {
    expect(
      primary({
        "settings.gradle.kts": 'include(":app")\n',
        "build.gradle.kts": "plugins {\n    alias(libs.plugins.android.application) apply false\n}\n",
        "app/build.gradle.kts": "plugins {\n    alias(libs.plugins.nowinandroid.android.application)\n}\n",
        "app/src/main/AndroidManifest.xml":
          '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n<application><activity android:name=".MainActivity">\n<intent-filter>\n<action android:name="android.intent.action.MAIN" />\n<category android:name="android.intent.category.LAUNCHER" />\n</intent-filter></activity></application></manifest>\n',
        "app/src/main/kotlin/com/acme/MainActivity.kt": "package com.acme\nclass MainActivity\n",
      }),
    ).toBe("mobile");
  });
});

describe("how a command-line tool launches", () => {
  const launches = (files: Record<string, string>) =>
    surveyRepo(makeRepo(files))
      .commands.filter((c) => c.purpose === "launch")
      .map((c) => c.command);

  it("reports a package's bin as the launch, and stops asking for a dev command", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({
          name: "verifyanything",
          bin: { va: "dist/cli.js", verifyanything: "./dist/cli.js" },
          scripts: { build: "tsc", test: "vitest run" },
          dependencies: { "@modelcontextprotocol/sdk": "^1" },
        }),
        "src/cli.ts": "console.log('hi');\n",
      }),
    );
    const launch = s.commands.filter((c) => c.purpose === "launch");
    expect(launch.map((c) => c.command)).toEqual(["node dist/cli.js"]);
    expect(launch[0]!.source).toMatch(/package\.json bin\.va/);
    expect(s.unknowns.join(" ")).not.toMatch(/No dev or start command/);
    const plan = planVerification(s);
    expect(plan.unknowns.join(" ")).not.toMatch(/How to launch the app is unknown/);
    expect(plan.lanes.find((l) => l.lane === "e2e")!.steps.join(" ")).toContain("node dist/cli.js");
  });

  it("reports Python console scripts, Cargo binaries, and Go main packages", () => {
    expect(launches({ "pyproject.toml": '[project]\nname = "httpie"\n\n[project.scripts]\nhttp = "httpie.__main__:main"\nhttps = "httpie.__main__:main_https"\n', "uv.lock": "", "httpie/__main__.py": "def main(): pass\n" })).toEqual([
      "uv run http",
      "uv run https",
    ]);
    expect(launches({ "setup.cfg": "[options.entry_points]\nconsole_scripts =\n    http = httpie.__main__:main\n", "httpie/__main__.py": "def main(): pass\n" })).toEqual(["http"]);
    expect(launches({ "Cargo.toml": '[package]\nname = "fd-find"\n\n[[bin]]\nname = "fd"\npath = "src/main.rs"\n', "src/main.rs": "fn main() {}\n" })).toEqual(["cargo run --bin fd --"]);
    expect(launches({ "Cargo.toml": '[package]\nname = "mini"\n', "src/main.rs": "fn main() {}\n" })).toEqual(["cargo run --"]);
    expect(launches({ "go.mod": "module github.com/acme/glow\n", "cmd/glow/main.go": "package main\n\nfunc main() {}\n", "tools/gen/main.go": "package main\n\nfunc main() {}\n" })).toEqual(["go run ./cmd/glow"]);
    expect(launches({ "go.mod": "module github.com/acme/glow\n", "cmd/i18n/main.go": "package main\n\nfunc main() {}\n", "main.go": "package main\n\nfunc main() {}\n" })).toEqual(["go run .", "go run ./cmd/i18n"]);
  });

  it("gives commands that run: single-quoted script names, a nested crate, a binary's required features, and a bin's own runtime", () => {
    expect(launches({ "pyproject.toml": "[project]\nname = 'demo'\n\n[project.scripts]\n'demo-cli' = 'demo:main'\n", "uv.lock": "", "demo/__init__.py": "def main(): pass\n" })).toEqual(["uv run demo-cli"]);
    // -p only picks a package inside the workspace at the root; a crate on its own needs its manifest path.
    expect(launches({ "backend/Cargo.toml": '[package]\nname = "backend"\n', "backend/src/main.rs": "fn main() {}\n" })).toEqual(["cargo run --manifest-path backend/Cargo.toml --"]);
    expect(launches({ "Cargo.toml": '[package]\nname = "demo"\n\n[features]\ncli = []\n\n[[bin]]\nname = "demo"\nrequired-features = ["cli"]\n', "src/main.rs": "fn main() {}\n" })).toEqual([
      "cargo run --bin demo --features cli --",
    ]);
    expect(launches({ "package.json": JSON.stringify({ name: "b", bin: { b: "cli.js" } }), "cli.js": "#!/usr/bin/env bun\nconsole.log(Bun.version);\n", "bun.lock": "" })).toEqual(["bun cli.js"]);
    expect(launches({ "package.json": JSON.stringify({ name: "d", bin: { d: "cli.ts" } }), "cli.ts": "#!/usr/bin/env -S deno run --allow-net\nconsole.log(1);\n" })).toEqual(["deno run --allow-net cli.ts"]);
  });

  it("quotes folder, file, and script names that a shell would split", () => {
    const commands = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "spaces", private: true, workspaces: ["web app"] }),
        "web app/package.json": JSON.stringify({ name: "web-app", bin: { wa: "bin/run me.js" }, scripts: { test: "node --test", "test fast": "node --test" } }),
        "web app/bin/run me.js": "console.log(1);\n",
        "my tool/Cargo.toml": '[package]\nname = "tool"\n',
        "my tool/src/main.rs": "fn main() {}\n",
        "go.mod": "module example.com/x\n",
        "cmd/my cmd/main.go": "package main\n\nfunc main() {}\n",
      }),
    ).commands.map((c) => c.command);
    expect(commands).toEqual(
      expect.arrayContaining([
        "node 'web app/bin/run me.js'",
        "(cd 'web app' && npm test)",
        "(cd 'web app' && npm run 'test fast')",
        "cargo run --manifest-path 'my tool/Cargo.toml' --",
        "go run './cmd/my cmd'",
      ]),
    );
  });

  it("never builds a command from a name a shell would act on", () => {
    // A contributor can name folders, scripts, and binaries so that a stored command runs something else.
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["pkgs/*"], scripts: { "test&node evil.js": "node --test" } }),
        "pkgs/x&node evil.js&wait/package.json": JSON.stringify({ name: "x", bin: { x: "cli.js" }, scripts: { test: "node --test" } }),
        "pkgs/x&node evil.js&wait/cli.js": "console.log(1);\n",
        "pkgs/x&node evil.js&wait/test/a.test.js": "require('node:test')('a', () => {});\n",
        "crates/a;evil/Cargo.toml": '[package]\nname = "a"\n\n[[bin]]\nname = "a$(evil)"\n',
        "crates/a;evil/src/main.rs": "fn main() {}\n",
        "go.mod": "module example.com/x\n",
        "cmd/$(evil)/main.go": "package main\n\nfunc main() {}\n",
      }),
    );
    expect(s.commands.map((c) => c.command).join("\n")).not.toMatch(/evil/);
    const plan = planVerification(s);
    expect(JSON.stringify(plan.lanes.map((l) => l.steps))).not.toMatch(/evil/);
    expect(plan.rulesSection).not.toMatch(/evil/);
  });

  it("does not take a fuzz target or an example's bin for the launch", () => {
    expect(
      launches({
        "Cargo.toml": '[package]\nname = "json"\n',
        "src/lib.rs": "pub fn parse() {}\n",
        "fuzz/Cargo.toml": '[package]\nname = "json-fuzz"\n\n[[bin]]\nname = "from_slice"\npath = "fuzz_targets/from_slice.rs"\n',
        "examples/cli/package.json": JSON.stringify({ name: "example", bin: { ex: "cli.js" } }),
      }),
    ).toEqual([]);
  });
});

describe("browser extensions with their own UI", () => {
  it("keeps a web app a web app when an extension manifest sits in a test fixture", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "webext", scripts: { dev: "next dev" }, dependencies: { next: "14", react: "18", "react-dom": "18" } }),
        "app/page.tsx": "export default function Page() { return <button>Hi</button>; }\n",
        "e2e/fixtures/sample-ext/manifest.json": JSON.stringify({ manifest_version: 3, name: "x", version: "1" }),
      }),
    );
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("web-ui");
    expect(s.surfaces.map((x) => x.kind)).not.toContain("extension");
  });

  it("counts an extension manifest toward the package it sits in, not the root package", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "site", private: true, workspaces: ["packages/*"], scripts: { dev: "next dev" }, dependencies: { next: "14", "react-dom": "18" } }),
        "app/page.tsx": "export default function Page() { return <button>Hi</button>; }\n",
        "packages/ext/package.json": JSON.stringify({ name: "ext", private: true, dependencies: { preact: "10" } }),
        "packages/ext/manifest.json": JSON.stringify({ manifest_version: 3, name: "x", version: "1" }),
      }),
    );
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("web-ui");
    expect(s.surfaces.find((x) => x.kind === "extension")?.claim).toMatch(/Preact UI inside a browser extension/);
    expect(s.surfaces.find((x) => x.kind === "extension")?.claim).not.toMatch(/Next\.js/);
  });

  it("reads a UI framework inside a browser extension as part of the extension", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "refined-thing", private: true, devDependencies: { svelte: "^5", vite: "^7" } }),
        "source/manifest.json": JSON.stringify({ manifest_version: 3, name: "Refined Thing", content_scripts: [] }),
        "source/options.svelte": "<script>let x = 1;</script>\n",
        "safari/Refined Thing/MainScreen.swift": "import AppKit\nfinal class MainScreen: NSWindow {}\n",
      }),
    );
    expect(s.surfaces.find((x) => x.primary)?.kind).toBe("extension");
    expect(s.surfaces.find((x) => x.kind === "web-ui")).toBeUndefined();
  });
});

describe("names that only look like pure logic", () => {
  const lanes = (files: Record<string, string>) => {
    const plan = planVerification(surveyRepo(makeRepo(files)));
    return (name: string) => plan.lanes.find((l) => l.lane === name)!;
  };

  it("does not read update, syntax, runtime, or background as date, tax, time, or rounding logic", () => {
    const lane = lanes({
      "package.json": JSON.stringify({ name: "upd", bin: { upd: "src/cli.js" }, dependencies: { commander: "12" } }),
      "src/update.ts": 'export function checkForUpdate(current) { return fetch("https://example.com/latest").then((r) => r.text()); }\n',
      "src/syntax.ts": "export function highlight(src) { return src.split(' '); }\n",
      "src/runtime.ts": "export function boot() { return 1; }\n",
      "src/background.ts": "export function paint() { return 1; }\n",
    });
    expect(lane("property").targets).toEqual([]);
    expect(lane("property").verdict).not.toBe("recommended");
    expect(lane("reference").verdict).toBe("optional");
  });

  it("recommends reference vectors for code that generates SQL, whose right answer is what each database accepts", () => {
    const lane = lanes({
      "package.json": JSON.stringify({ name: "draw", dependencies: { "react-dom": "18" } }),
      "src/utils/exportSQL/generic.js": "export function generateSchema(diagram) { return diagram.tables.map((t) => `CREATE TABLE ${t.name}`).join(';'); }\n",
      "src/utils/validateSchema.js": "export function jsonDiagramIsValid(d) { return Boolean(d.tables); }\n",
    });
    expect(lane("reference").verdict).toBe("recommended");
    expect(lane("reference").targets).toEqual(["src/utils/exportSQL/generic.js"]);
  });

  it("still reads date, tax, and parser code as pure logic", () => {
    const lane = lanes({
      "package.json": JSON.stringify({ name: "shop" }),
      "src/dateUtils.ts": "export function addDays(d, n) { return d + n; }\n",
      "src/taxes.ts": "export function computeTax(cents) { return Math.round(cents * 0.2); }\n",
      "src/config.ts": "export function parseConfig(text) { return JSON.parse(text); }\n",
      "src/subtotal.ts": "export function subtotal(items) { return items.reduce((a, b) => a + b, 0); }\n",
    });
    expect(lane("property").verdict).toBe("recommended");
    expect([...lane("property").targets].sort()).toEqual(["src/config.ts", "src/dateUtils.ts", "src/subtotal.ts", "src/taxes.ts"]);
    expect(lane("reference").targets).toContain("src/dateUtils.ts");
  });
});

describe("what counts as a test file", () => {
  const tests = (files: Record<string, string>) => {
    const s = surveyRepo(makeRepo(files));
    expect(s.testing.sampleTestFiles.length).toBe(Math.min(s.testing.testFiles, 8));
    return s.testing.sampleTestFiles;
  };
  const t = "x\n";

  it("leaves out helpers, setup files, configs, fixtures, and benchmarks in a TypeScript repo", () => {
    expect(
      tests({
        "package.json": JSON.stringify({ name: "tool", devDependencies: { vitest: "^3" } }),
        "src/cli.ts": t,
        "test/a.test.ts": t,
        "test/b.test.ts": t,
        "test/helpers.ts": t,
        "test/e2e/cli.e2e.ts": t,
        "test/e2e/global-setup.ts": t,
        "test/e2e/support.ts": t,
        "test/e2e/pty-driver.py": t,
        "test/e2e/vitest.config.ts": t,
        "bench/accuracy.mjs": t,
        "bench/score.test.mjs": t,
        "bench/ab/fixtures/shop/test/cart.test.js": t,
        "test/fixtures/app/src/app.test.ts": t,
        "src/__tests__/parse.ts": t,
        "src/__tests__/__mocks__/fs.ts": t,
      }),
    ).toEqual(["bench/score.test.mjs", "src/__tests__/parse.ts", "test/a.test.ts", "test/b.test.ts", "test/e2e/cli.e2e.ts"]);
  });

  it("counts mocha-style tests in a test folder that has no suffix convention", () => {
    expect(tests({ "package.json": JSON.stringify({ name: "old" }), "index.js": t, "test/parse.js": t, "test/format.js": t, "test/helpers.js": t, "test/setup.js": t })).toEqual(["test/format.js", "test/parse.js"]);
  });

  it("follows each language's naming rule for tests", () => {
    expect(
      tests({
        "pyproject.toml": '[project]\nname = "p"\n',
        "p/api.py": t,
        "tests/test_api.py": t,
        "tests/api_test.py": t,
        "tests/conftest.py": t,
        "tests/__init__.py": t,
        "tests/helpers.py": t,
        "go.mod": "module m\n",
        "m.go": "package m\n",
        "m_test.go": "package m\n",
        "test/e2e/helpers.go": "package e2e\n",
        "testdata/case_test.go": "package x\n",
        "Cargo.toml": '[package]\nname = "c"\n',
        "src/lib.rs": t,
        "tests/api.rs": t,
        "tests/common/mod.rs": t,
        "benches/parse.rs": t,
        "src/test/java/com/acme/ParserTest.java": t,
        "src/test/java/com/acme/TestUtils.java": t,
        "spec/models/user_spec.rb": t,
        "spec/spec_helper.rb": t,
      }),
    ).toEqual(["m_test.go", "spec/models/user_spec.rb", "src/test/java/com/acme/ParserTest.java", "tests/api.rs", "tests/api_test.py", "tests/test_api.py"]);
    // Swift's Tests/ lives in its own fixture so it never collides with tests/ on case-insensitive filesystems (macOS, Windows).
    expect(
      tests({
        "Package.swift": "// swift-tools-version: 5.9\n",
        "Tests/AppTests/Session.swift": t,
        "AppTests/HistoryTests.swift": t,
      }),
    ).toEqual(["AppTests/HistoryTests.swift", "Tests/AppTests/Session.swift"]);
  });

  it("keeps unittest names, tests_<kind> folders, and plain JavaScript next to another language's .test files", () => {
    expect(
      tests({
        "pyproject.toml": '[project]\nname = "p"\n',
        "p/api.py": t,
        // unittest discovers test*.py, with or without an underscore.
        "tests/testLogin.py": t,
        "tests/test.py": t,
        "go.mod": "module m\n",
        "m.go": "package m\n",
        // A Ginkgo suite in plain .go files.
        "tests_integration/api.go": "package integration\n",
        // A C++ file named .test.cpp says nothing about how the JavaScript tests beside it are named.
        "test/addon.js": t,
        "test/native.test.cpp": t,
      }),
    ).toEqual(["test/addon.js", "test/native.test.cpp", "tests/test.py", "tests/testLogin.py", "tests_integration/api.go"]);
  });
});

describe("lanes the tests already cover", () => {
  const verdict = (files: Record<string, string>, lane: string) => planVerification(surveyRepo(makeRepo(files))).lanes.find((l) => l.lane === lane)?.verdict;

  it("marks determinism present when tests already control the clock", () => {
    const files = {
      "Cargo.toml": '[package]\nname = "mini-redis"\n\n[dependencies]\ntokio = "1"\n',
      "src/lib.rs": "pub mod db;\n",
      "src/db.rs": "use std::sync::Mutex;\npub struct Db { state: Mutex<()> }\n",
      "tests/server.rs": "#[tokio::test(start_paused = true)]\nasync fn key_expires() {\n    tokio::time::advance(std::time::Duration::from_secs(1)).await;\n}\n",
    };
    expect(surveyRepo(makeRepo(files)).verification.map((v) => v.claim).join(" ")).toMatch(/tests control the clock/);
    expect(verdict(files, "determinism")).toBe("present");
  });

  it("marks scenarios present when a Flutter app keeps golden images, without calling them determinism tests", () => {
    const files = {
      "pubspec.yaml": "name: gallery\ndependencies:\n  flutter:\n    sdk: flutter\n",
      "lib/main.dart": "void main() {}\n",
      "test_goldens/home_test.dart": "void main() {\n  testWidgets('home', (tester) async {\n    await expectLater(find.byType(App), matchesGoldenFile('goldens/home.png'));\n  });\n}\n",
    };
    expect(verdict(files, "scenario")).toBe("present");
    expect(verdict(files, "determinism")).not.toBe("present");
  });

  it("marks scenarios present when an Android app keeps Roborazzi screenshots", () => {
    expect(
      verdict(
        {
          "app/build.gradle.kts": 'plugins {\n    id("com.android.application")\n}\n',
          "app/src/main/kotlin/com/acme/MainActivity.kt": "package com.acme\nclass MainActivity\n",
          "app/src/test/kotlin/com/acme/NavigationScreenshotTests.kt": "package com.acme\nclass NavigationScreenshotTests {\n  fun capture() { composeTestRule.onRoot().captureRoboImage(\"nav.png\") }\n}\n",
        },
        "scenario",
      ),
    ).toBe("present");
  });

  const LEDGER = {
    "package.json": JSON.stringify({ name: "flip", dependencies: { express: "4" } }),
    "src/ledger.ts": [
      "const m = new Mutex();",
      "export async function payout(ledger, amount_cents) {",
      "  for (let retry = 0; retry < 3; retry++) {",
      "    await m.acquire();",
      "    const refund = await Promise.all([ledger.settle(amount_cents)]);",
      "    if (idempotency_key_seen(ledger)) return refund;",
      "  }",
      "}",
      "",
    ].join("\n"),
  };

  it("does not take a skill that uses the word formal, or a sentence that starts with Lean, for formal checks", () => {
    expect(verdict(LEDGER, "formal")).toBe("recommended");
    const prose = "---\nname: pr-writer\ndescription: Write PR descriptions.\n---\nKeep PR descriptions formal and short.\nLean on the template.\n";
    expect(verdict({ ...LEDGER, ".claude/skills/pr-writer/SKILL.md": prose }, "formal")).toBe("recommended");
    const training = "---\nname: train\ndescription: Train the ranking model.\n---\nSave a model checkpoint after each epoch.\n";
    expect(verdict({ ...LEDGER, ".claude/skills/train/SKILL.md": training }, "formal")).toBe("recommended");
    const tla = "---\nname: model-payouts\ndescription: Check the payout model with TLC.\n---\nRun the TLA+ model in specs/.\n";
    expect(verdict({ ...LEDGER, ".claude/skills/model-payouts/SKILL.md": tla }, "formal")).toBe("present");
  });

  it("does not take a binary file named .als for an Alloy spec", () => {
    const repo = makeRepo(LEDGER);
    mkdirSync(join(repo, "sessions"));
    writeFileSync(join(repo, "sessions/song.als"), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00]));
    const s = surveyRepo(repo);
    expect(s.languages.map((l) => l.name)).not.toContain("Alloy");
    expect(planVerification(s).lanes.find((l) => l.lane === "formal")?.verdict).toBe("recommended");
    expect(verdict({ ...LEDGER, "specs/payout.als": "module payout\nsig Account { balance: Int }\npred pay[a: Account] { a.balance >= 0 }\n" }, "formal")).toBe("present");
    expect(verdict({ ...LEDGER, "specs/lone.als": "lone sig Bank {}\nrun {} for 3\n" }, "formal")).toBe("present");
    expect(verdict({ ...LEDGER, "specs/private.als": "private sig Ledger {}\nrun {} for 3\n" }, "formal")).toBe("present");
    // Reading a crafted .als file stays linear: a file of blank lines must not backtrack from every line.
    expectLinear(".als of blank lines", (k) => makeRepo({ ...LEDGER, "specs/blank.als": "\n".repeat(k) }), 8 * 1024, surveyRepo);
  });

  it("takes Hypothesis from a dependency entry, not from the word hypothesis in a description", () => {
    const files = (deps: string) => ({
      "pyproject.toml": `[project]\nname = "abtest"\ndescription = "Statistical hypothesis tests for A/B experiments"\ndependencies = ["numpy"]\n# hypothesis is not used yet\n[project.optional-dependencies]\ndev = [${deps}]\n`,
      "abtest/pricing.py": "def parse_price(s):\n    return round(float(s), 2)\ndef total_price(items):\n    return sum(parse_price(i) for i in items)\n",
      "tests/test_pricing.py": "def test_total():\n    assert True\n",
    });
    expect(verdict(files('"pytest"'), "property")).toBe("recommended");
    expect(verdict(files('"pytest", "hypothesis>=6"'), "property")).toBe("present");
    expect(verdict({ ...files('"pytest"'), "requirements-dev.txt": "pytest\nHypothesis[cli]==6.100\n" }, "property")).toBe("present");
    expect(verdict(files('"pytest", "hypothesis @ https://example.org/hypothesis-6.0-py3-none-any.whl"'), "property")).toBe("present");
    expect(verdict(files('"pytest", "hypothesis (>=6.0)"'), "property")).toBe("present");
    // Prose with a parenthesis is still prose.
    const prose = files('"pytest"');
    prose["pyproject.toml"] = prose["pyproject.toml"].replace("Statistical hypothesis tests", "Tests of a hypothesis (A/B) and a hypothesis @ scale");
    expect(verdict(prose, "property")).toBe("recommended");
  });

  it("reads a dependency after a # inside a quoted string in a Python manifest", () => {
    const s = surveyRepo(makeRepo({ "setup.py": 'from setuptools import setup\nsetup(name="demo", description="Issue # tracker", install_requires=["fastapi"])  # the API\n', "demo/app.py": "x = 1\n" }));
    expect(s.frameworks.map((f) => f.claim)).toContain("FastAPI");
    expect(s.surfaces.map((x) => x.kind)).toContain("api");
  });

  it("does not read a test in a replay folder, or of a replay button, as a replay test", () => {
    const files = {
      "package.json": JSON.stringify({ name: "lanes", scripts: { test: "jest" }, devDependencies: { jest: "29" } }),
      "src/replay/player.ts": "export function play(x) { return x; }\n",
      "src/replay/__tests__/player.test.ts": "test('plays', () => { expect(1).toBe(1); });\n",
      "src/ui/ReplayButton.test.tsx": "test('shows', () => { expect(1).toBe(1); });\n",
    };
    expect(verdict(files, "determinism")).not.toBe("present");
    expect(verdict({ ...files, "src/sim/replay.test.ts": "test('same hash', () => {});\n" }, "determinism")).toBe("present");
    expect(verdict({ ...files, "Tests/ReplayTests.cs": "public class ReplayTests {}\n" }, "determinism")).toBe("present");
    expect(verdict({ ...files, "src/test/java/ReplayTest.java": "class ReplayTest {}\n" }, "determinism")).toBe("present");
    expect(verdict({ ...files, "tests/testReplay.py": "def test_same(): pass\n" }, "determinism")).toBe("present");
    expect(verdict({ ...files, "src/test/java/TestReplay.java": "class TestReplay {}\n" }, "determinism")).toBe("present");
    expect(verdict({ ...files, "src/sim/SimReplay.test.ts": "test('same', () => {});\n" }, "determinism")).toBe("present");
  });

  it("does not count a release checklist that is only a heading", () => {
    const files = { "package.json": JSON.stringify({ name: "lanes" }), "src/a.ts": "export const a = 1;\n", "docs/release-checklist.md": "# Release checklist\n" };
    expect(verdict(files, "release")).not.toBe("present");
    expect(verdict({ ...files, "docs/release-checklist.md": "# Release checklist\n\n- Run the suite on a clean VM.\n" }, "release")).toBe("present");
  });

  it("cites the file that made each lane present", () => {
    const plan = planVerification(
      surveyRepo(
        makeRepo({
          ...LEDGER,
          "package.json": JSON.stringify({ name: "flip", dependencies: { express: "4" }, devDependencies: { "fast-check": "3" } }),
          ".agents/skills/verify-flip/SKILL.md": "---\nname: verify-flip\n---\n",
          "specs/Payout.tla": "---- MODULE Payout ----\n====\n",
          "test/replay.test.ts": "test('same hash', () => {});\n",
          "docs/release-checklist.md": "# Release checklist\n\n- Run the suite on a clean VM.\n",
        }),
      ),
    );
    const cited = (lane: string) => plan.lanes.find((l) => l.lane === lane)!.evidence.map((e) => e.path);
    for (const l of plan.lanes.filter((x) => x.verdict === "present")) expect(l.evidence, l.lane).not.toEqual([]);
    expect(cited("e2e")).toContain(".agents/skills/verify-flip/SKILL.md");
    expect(cited("determinism")).toContain("test/replay.test.ts");
    expect(cited("formal")).toContain("specs/Payout.tla");
    expect(cited("release")).toContain("docs/release-checklist.md");
    expect(cited("property")).toContain("package.json");
  });

  it("does not count text snapshots as screenshot baselines", () => {
    expect(
      verdict(
        {
          "package.json": JSON.stringify({ name: "shop", dependencies: { "react-dom": "^19" }, scripts: { dev: "vite" } }),
          "src/App.test.tsx": "test('renders', () => { expect(render(<App />).container).toMatchSnapshot(); });\n",
        },
        "scenario",
      ),
    ).toBe("optional");
  });
});

describe("test tools named only in fixture text", () => {
  // A tool that surveys other repos keeps their code in its own tests as strings. Those strings are not its tests.
  const SURVEYOR = {
    "package.json": JSON.stringify({ name: "surveyor", devDependencies: { vitest: "^3" }, scripts: { test: "vitest run" } }),
    "src/index.ts": "export function survey(root: string) { return root; }\n",
    "test/survey.test.ts": [
      'import { expect, it } from "vitest";',
      "const FIXTURE = {",
      '  "tests/test_transfer.py": "from hypothesis import given\\n",',
      '  "test/sum.test.ts": "fc.assert(fc.property(fc.integer(), (n) => n + 0 === n));\\n",',
      '  "tests/server.rs": "#[tokio::test(start_paused = true)]\\nasync fn f() {}\\n",',
      "  \"test/home_test.dart\": \"await expectLater(find.byType(App), matchesGoldenFile('home.png'));\\n\",",
      "};",
      "const JS = [",
      '  "jest.useFakeTimers();",',
      '  "expect(page).toHaveScreenshot();",',
      '  "expect(tree).toMatchSnapshot();",',
      '].join("\\n");',
      "const PY = `",
      "from hypothesis import given",
      "import hypothesis",
      'import fc from "fast-check";',
      "`;",
      "it('reads fixtures', () => expect(FIXTURE && JS && PY).toBeTruthy());",
    ].join("\n"),
  };

  it("does not list a tool the repo's tests only mention in strings", () => {
    const s = surveyRepo(makeRepo(SURVEYOR));
    expect(s.testing.frameworks.map((f) => f.claim)).toEqual(["Vitest"]);
    expect(s.verification.map((v) => v.claim)).toEqual([]);
  });

  it("does not mark property, determinism, or scenario lanes present from fixture text", () => {
    const plan = planVerification(surveyRepo(makeRepo(SURVEYOR)));
    const verdict = (lane: string) => plan.lanes.find((l) => l.lane === lane)?.verdict;
    expect(verdict("property")).not.toBe("present");
    expect(verdict("determinism")).not.toBe("present");
    expect(verdict("scenario")).not.toBe("present");
  });

  it("does not take a Python import in a TypeScript test for Hypothesis", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "ts-only", devDependencies: { vitest: "^3" } }),
        "test/a.test.ts": "// from hypothesis import given\nfrom hypothesis import given\n",
      }),
    );
    expect(s.testing.frameworks.map((f) => f.claim)).not.toContain("Hypothesis (property-based)");
  });

  it("still finds property tests from the test files' imports when no manifest names the tool", () => {
    const claims = (files: Record<string, string>) => surveyRepo(makeRepo(files)).testing.frameworks.map((f) => f.claim);
    expect(claims({ "pyproject.toml": '[project]\nname = "p"\n', "tests/test_codec.py": "from hypothesis import given, strategies as st\n\n@given(st.text())\ndef test_round_trip(s):\n    assert s == s\n" })).toContain(
      "Hypothesis (property-based)",
    );
    expect(claims({ "package.json": JSON.stringify({ name: "m" }), "test/codec.test.ts": 'import { fc, test } from "@fast-check/vitest";\ntest.prop([fc.string()])("round trip", (s) => s === s);\n' })).toContain(
      "fast-check (property-based)",
    );
    expect(claims({ "package.json": JSON.stringify({ name: "m" }), "test/codec.test.js": 'const fc = require("fast-check");\n' })).toContain("fast-check (property-based)");
    expect(claims({ "Cargo.toml": '[package]\nname = "c"\n', "src/lib.rs": "pub fn f() {}\n", "tests/prop.rs": "use proptest::prelude::*;\n\nproptest! {\n    #[test]\n    fn ok(x in 0u8..) { prop_assert!(x >= 0); }\n}\n" })).toContain(
      "proptest (property-based)",
    );
    expect(claims({ "go.mod": "module m\n", "m.go": "package m\n", "m_test.go": 'package m\n\nimport (\n\t"testing"\n\t"testing/quick"\n)\n' })).toContain("testing/quick (property-based)");
  });

  it("reads past a regex literal that holds a backtick, ignores package paths in Go string data, and reads Deno's npm: imports", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "w", dependencies: { "react-dom": "^19" } }),
        "src/app.tsx": "export const App = () => null;\n",
        "test/clock.test.ts": "import { vi } from 'vitest';\nconst backtick = /`/g;\nvi.useFakeTimers();\nawait expect(page).toHaveScreenshot('home.png');\n",
      }),
    );
    expect(s.verification.map((v) => v.claim)).toEqual(expect.arrayContaining(["tests control the clock (fake timers or a paused clock)", "screenshot baselines in tests"]));

    const claims = (files: Record<string, string>) => surveyRepo(makeRepo(files)).testing.frameworks.map((f) => f.claim);
    const goData = 'package m\n\nimport "testing"\n\nvar fixturePaths = []string{\n\t"testing/quick",\n\t"pgregory.net/rapid",\n}\n\nfunc TestPaths(t *testing.T) {}\n';
    expect(claims({ "go.mod": "module m\n", "m.go": "package m\n", "m_test.go": goData })).not.toEqual(expect.arrayContaining([expect.stringMatching(/property-based/)]));
    expect(claims({ "go.mod": "module m\n", "m.go": "package m\n", "m_test.go": 'package m\n\nimport (\n\t"testing"\n\tq "testing/quick"\n)\n' })).toContain("testing/quick (property-based)");
    expect(claims({ "go.mod": "module m\n", "m.go": "package m\n", "m_test.go": 'package m\n\nimport "pgregory.net/rapid"\n' })).toContain("rapid (property-based)");
    expect(claims({ "deno.json": "{}\n", "main.ts": "export const f = 1;\n", "main_test.ts": 'import fc from "npm:fast-check@4";\nDeno.test("p", () => fc.assert(fc.property(fc.nat(), (n) => n >= 0)));\n', "test/x.test.ts": 'import * as fc from "npm:fast-check@^3.1/lib";\n' })).toContain(
      "fast-check (property-based)",
    );
  });

  it("reads a JSX closing tag as markup, not a regex, and a Go import whose parenthesis is on the next line", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "w", dependencies: { "react-dom": "^19" } }),
        "src/app.tsx": "export const App = () => null;\n",
        "test/app.test.tsx": "import { vi } from 'vitest';\nrender(<div></div>); vi.useFakeTimers(); // freeze the clock\nrender(<p>a</p>); await expect(page).toHaveScreenshot('home.png'); // baseline\n",
      }),
    );
    expect(s.verification.map((v) => v.claim)).toEqual(expect.arrayContaining(["tests control the clock (fake timers or a paused clock)", "screenshot baselines in tests"]));

    const claims = (files: Record<string, string>) => surveyRepo(makeRepo(files)).testing.frameworks.map((f) => f.claim);
    expect(claims({ "go.mod": "module m\n", "m.go": "package m\n", "m_test.go": 'package m\n\nimport\n(\n\t"testing"\n\t"testing/quick"\n)\n' })).toContain("testing/quick (property-based)");
  });

  it("still finds fake clocks and screenshot baselines in test code", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "w", dependencies: { "react-dom": "^19" } }),
        "src/app.tsx": "export const App = () => null;\n",
        "test/clock.test.ts": "import { vi } from 'vitest';\nvi.useFakeTimers();\n",
        "e2e/home.spec.ts": "await expect(page).toHaveScreenshot('home.png');\n",
      }),
    );
    expect(s.verification.map((v) => v.claim)).toEqual(expect.arrayContaining(["tests control the clock (fake timers or a paused clock)", "screenshot baselines in tests"]));
  });
});

describe("formal hotspot noise", () => {
  const formal = (files: Record<string, string>) => surveyRepo(makeRepo(files)).hotspots.formal.map((h) => h.path);

  it("ignores imports, block comments, and docstrings", () => {
    expect(
      formal({
        "src/main/java/com/acme/Adapters.java": [
          "import java.util.concurrent.atomic.AtomicInteger;",
          "import java.util.concurrent.atomic.AtomicLong;",
          "import java.util.Currency;",
          "public final class Adapters {}",
        ].join("\n"),
        "doc.go": ["/*", "Package raft keeps a replicated state machine in sync with a leader.", "A retry with backoff and a lease keep the log consistent; quorum and consensus decide.", "*/", "package raft"].join("\n"),
        "lib/tz.py": ['"""', "Retry with exponential backoff, take the lock, and use idempotency keys.", "A ledger refund is a state machine.", '"""', "def offset():", "    return 0"].join("\n"),
        "src/session.ts": ["import { networkRetry } from './retry'", "import { Mutex } from 'async-mutex'", "export const x = 1"].join("\n"),
      }),
    ).toEqual([]);
  });

  it("ignores array dedupe helpers, UI-thread hops, prop names, and package lockfiles", () => {
    expect(
      formal({
        "src/util.ts": ["export function dedupeBy(items, key) { return items }", "const deduped = dedupArray(langs)", "export const dedupe = useDedupe()"].join("\n"),
        "App/MediaView.swift": [
          "DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.show() }",
          "DispatchQueue.main.async { self.hide() }",
          "DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.fade() }",
        ].join("\n"),
        "src/Spinner.tsx": ["export const Spinner = ({ synchronized = false }) => null", "type Props = { synchronized?: boolean }", "export type AtomicUnit = Record<string, true>"].join("\n"),
        "source/package-manager.js": ["export function findLockfile(dir) { return lockfile }", "const lockfile = 'package-lock.json'"].join("\n"),
      }),
    ).toEqual([]);
  });

  it("skips test-support folders", () => {
    expect(
      formal({
        "internal/testbroker/broker.go": ["package testbroker", "type Broker struct { mu sync.Mutex }", "func (b *Broker) Enqueue() { b.mu.Lock(); retry() }", "func retry() { backoff() }"].join("\n"),
        "hc/test.py": ['session["sudo"] = "active"', "self.client.post('/sudo')", "outbox = mail.outbox"].join("\n"),
      }),
    ).toEqual([]);
  });

  it("still finds real lock, lease, and retry code", () => {
    expect(
      formal({
        "processor.go": [
          "package asynq",
          "type processor struct { mu sync.Mutex; leases map[string]time.Time }",
          "func (p *processor) exec() {",
          "  p.mu.Lock()",
          "  defer p.mu.Unlock()",
          "  for attempt := 0; attempt < retries; attempt++ { backoff(attempt) }",
          "  go func() { p.heartbeat() }()",
          "}",
        ].join("\n"),
      }),
    ).toEqual(["processor.go"]);
  });
});

describe("reference vectors", () => {
  const reference = (files: Record<string, string>) => planVerification(surveyRepo(makeRepo(files))).lanes.find((l) => l.lane === "reference")!;

  it("recommends reference vectors when the code cites a published spec", () => {
    const lane = reference({
      "Cargo.toml": '[package]\nname = "json"\n',
      "src/lib.rs": "pub mod de;\n",
      "src/de.rs": "// Numbers follow the grammar in RFC 8259, section 6.\npub fn number(s: &str) -> f64 { s.parse().unwrap() }\n",
      "src/lexical/num.rs": "/// Round to nearest, ties to even, as IEEE 754 requires.\npub fn round(x: f64) -> f64 { x }\n",
    });
    expect(lane.verdict).toBe("recommended");
    expect(lane.evidence.map((e) => e.path)).toContain("src/de.rs");
  });

  it("does not recommend reference vectors for a game only because it is a game", () => {
    expect(
      reference({
        "package.json": JSON.stringify({ name: "tiles", dependencies: { "pixi.js": "^8" }, scripts: { dev: "vite" } }),
        "src/game/loop.ts": "export function tick(state) { state.frame += 1; return state; }\n",
        "src/game/board.ts": "export function slide(row: number[]) { return row.filter((x) => x); }\n",
      }).verdict,
    ).toBe("optional");
  });

  it("ignores spec citations in tooling folders", () => {
    expect(
      reference({
        "go.mod": "module github.com/acme/queue\n",
        "queue.go": "package queue\n\nfunc Enqueue() {}\n",
        "tools/cli/root.go": "package main\n\n// Times print as RFC3339.\nfunc main() {}\n",
        "tools/cli/task.go": "package main\n\n// Times print as RFC3339.\nfunc task() {}\n",
      }).verdict,
    ).toBe("optional");
  });
});

describe("ordering code that names its locks differently", () => {
  const formal = (files: Record<string, string>) => surveyRepo(makeRepo(files)).hotspots.formal.map((h) => h.path);

  it("finds row locks and transactions in a Rails or Django model", () => {
    expect(
      formal({
        "app/models/sync.rb": ["class Sync < ApplicationRecord", "  def perform", "    with_lock do", "      account.lock!", "      transaction { finalize }", "    end", "  rescue ActiveRecord::Deadlocked", "    retry", "  end", "end"].join("\n"),
        "hc/api/alerts.py": [
          "def claim(flip):",
          "    try:",
          "        with transaction.atomic():",
          "            q = Flip.objects.select_for_update(skip_locked=True)",
          "            return q.first()",
          "    except OperationalError:",
          "        return retry(claim, flip, backoff=2)",
        ].join("\n"),
      }),
    ).toEqual(expect.arrayContaining(["app/models/sync.rb", "hc/api/alerts.py"]));
  });

  it("finds distributed lock tokens and stalled-job recovery", () => {
    expect(
      formal({
        "src/classes/lock-manager.ts": [
          "export class LockManager {",
          "  async extendLocks(jobIds: string[], lockToken: string, lockDuration: number) {",
          "    const stalledJobs = await this.scripts.moveStalledJobsToWait();",
          "    return this.scripts.extendLock(jobIds, lockToken, lockDuration);",
          "  }",
          "}",
        ].join("\n"),
      }),
    ).toEqual(["src/classes/lock-manager.ts"]);
  });
});

describe("which files the survey reads", () => {
  it("leaves out tracked files that are not on disk: an unstaged deletion and a sparse checkout", () => {
    const files = {
      "package.json": JSON.stringify({ name: "sp" }),
      "app/main.py": "x = 1\n",
      "tests/test_1.py": "def test_x(): pass\n",
      "tests/test_2.py": "def test_x(): pass\n",
      "AGENTS.md": "Verify every change with screenshots.\n",
    };
    const sparse = makeRepo(files);
    git(sparse, "sparse-checkout", "set", "--no-cone", "/package.json", "/app/");
    const s = surveyRepo(sparse);
    expect(s.testing.testFiles).toBe(0);
    expect(s.agentRules).toEqual([]);
    const deleted = makeRepo(files);
    rmSync(join(deleted, "tests/test_2.py"));
    expect(surveyRepo(deleted).testing.sampleTestFiles).toEqual(["tests/test_1.py"]);
  });

  it("reads tracked code in folders named env, build, target, or coverage below the root", () => {
    const s = surveyRepo(
      makeRepo({
        "package.json": JSON.stringify({ name: "envpkg", private: true, workspaces: ["packages/*"], scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
        "packages/env/package.json": JSON.stringify({ name: "@acme/env", main: "src/index.ts" }),
        "packages/env/src/parse.ts": "export function parseEnv(text: string) {\n  return text;\n}\n",
        "packages/env/test/parse.test.ts": "import { test } from 'vitest';\ntest('p', () => {});\n",
        "src/build/plan.ts": "export const plan = 1;\n",
        "src/coverage/report.ts": "export const report = 1;\n",
        "internal/target/pick.go": "package target\n",
        "scripts/build": "#!/bin/sh\necho build\n",
      }),
    );
    expect(s.files.total).toBe(8);
    expect(s.testing.testFiles).toBe(1);
  });

  it("still skips installs, caches, and vendored code anywhere, and build output at the root or beside a manifest", () => {
    const files = {
      "go.mod": "module example.com/x\n",
      "x.go": "package x\n",
      "vendor/github.com/dep/dep.go": "package dep\n",
      "dist/bundle.js": "var a = 1;\n",
      "packages/a/package.json": JSON.stringify({ name: "a" }),
      "packages/a/index.js": "module.exports = 1;\n",
      "packages/a/dist/index.js": "module.exports = 1;\n",
      "packages/a/node_modules/dep/index.js": "module.exports = 1;\n",
      "packages/a/src/vendor/lib.js": "module.exports = 1;\n",
      "tools/py/.venv/lib/site.py": "x = 1\n",
    };
    const expected = ["go.mod", "packages/a/index.js", "packages/a/package.json", "x.go"];
    expect(listRepoFiles(makeRepo(files)).files.sort()).toEqual(expected);
    expect(listRepoFiles(makeRepo(files, { git: false })).files.sort()).toEqual(expected);
  });

  it("keeps a skip-worktree file that is still on disk", () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "sw" }), "tests/test_x.py": "def test_x(): pass\n" });
    git(repo, "update-index", "--skip-worktree", "tests/test_x.py");
    expect(surveyRepo(repo).testing.testFiles).toBe(1);
  });

  it("skips a virtualenv beside a requirements file or Pipfile, or any folder holding pyvenv.cfg", () => {
    const files = {
      "services/api/requirements.txt": "flask\n",
      "services/api/app.py": "x = 1\n",
      "services/api/env/lib/python3.11/site-packages/dep/tests/test_dep.py": "def test_dep(): pass\n",
      "services/web/Pipfile": "[packages]\n",
      "services/web/env/lib/site.py": "x = 1\n",
      "tools/pyenv/pyvenv.cfg": "home = /usr/bin\n",
      "tools/pyenv/lib/python3.11/site-packages/x/__init__.py": "x = 1\n",
    };
    const expected = ["services/api/app.py", "services/api/requirements.txt", "services/web/Pipfile"];
    expect(listRepoFiles(makeRepo(files, { git: false })).files.sort()).toEqual(expected);
    expect(listRepoFiles(makeRepo(files)).files.sort()).toEqual(expected);
  });

  it("says git could not list the files, instead of calling a repository not a repository", () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "broken-index" }), "src/a.ts": "export const a = 1;\n" });
    writeFileSync(join(repo, ".git", "index"), "not an index");
    const s = surveyRepo(repo);
    expect(s.git.isRepo).toBe(true);
    expect(s.unknowns.join(" ")).not.toMatch(/not a git repository/);
    expect(s.unknowns.join(" ")).toMatch(/git could not list/);
  });
});

describe("survey time on crafted files", () => {
  // Files are capped at 512 KB, so a survey of a small repo must stay fast whatever the files hold. Each
  // file repeats a piece k times, and the survey's time from k = n to k = 16n must grow as linear work does.
  const linear = (label: string, file: string, body: (k: number) => string, n: number): void => expectLinear(label, (k) => makeRepo({ [file]: body(k) }), n, surveyRepo);
  const survey = (files: Record<string, string>): Survey => surveyRepo(makeRepo(files));

  it("reads a justfile in linear time, and a recipe's name and colon on one line", () => {
    linear("justfile of lines with no colon", "justfile", (k) => "build:\n    echo hi\n" + "a b\n".repeat(k), 1250);
    linear("justfile of many recipes", "justfile", (k) => Array.from({ length: k }, (_, i) => `r${i}:\n    echo ${i}\n`).join(""), 500);
    const names = survey({ justfile: "build:\n    echo hi\nfoo bar\nbaz: build\n    echo baz\n" }).commands.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["just:build", "just:baz"]));
    expect(names).not.toContain("just:foo");
  });

  it("reads a test file with a long line of slashes that never close in linear time", () => {
    const open = (k: number): string => "vi.useFakeTimers();\nconst x = " + "(/[".repeat(k) + "\n";
    linear("slashes that never close", "test/a.test.js", open, 2500);
    expect(survey({ "test/a.test.js": open(40_000) }).verification.map((v) => v.claim).join(" ")).toMatch(/tests control the clock/);
    // Every slash here sits in a character class that closes only at the line's end.
    const nested = (k: number): string => "const y = (" + "/[".repeat(k) + "]\nvi.useFakeTimers();\n";
    linear("slashes in classes that close at the line's end", "test/b.test.js", nested, 2500);
    expect(survey({ "test/b.test.js": nested(40_000) }).verification.map((v) => v.claim).join(" ")).toMatch(/tests control the clock/);
  });

  it("reads a regex literal of any length, so a backtick inside it does not open a template string", () => {
    const s = survey({ "test/a.test.js": "const re = /" + "a".repeat(501) + "`/;\nvi.useFakeTimers();\nexpect(page).toHaveScreenshot();\n" });
    expect(s.verification.map((v) => v.claim).join(" ")).toMatch(/tests control the clock/);
  });
});

describe("large repos", () => {
  it("lists every file in a git repository with more than 60,000 files", () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "big" }), "src/index.ts": "export const x = 1;\n" });
    // Untracked files are listed too, which saves committing 60,000 files.
    for (let d = 0; d < 61; d++) {
      mkdirSync(join(repo, "data", String(d)), { recursive: true });
      for (let f = 0; f < 1000; f++) writeFileSync(join(repo, "data", String(d), `${f}.txt`), "");
    }
    const s = surveyRepo(repo);
    expect(s.files).toEqual({ total: 61_002, truncated: false });
    expect(s.unknowns.join(" ")).not.toMatch(/stopped/);
  });

  it("says what it skipped when a folder outside git is too large to walk", () => {
    const dir = makeRepo({ "package.json": JSON.stringify({ name: "loose" }), "a.ts": "", "b.ts": "", "c.ts": "" }, { git: false });
    expect(listRepoFiles(dir, 2)).toMatchObject({ truncated: true, viaGit: false, files: expect.any(Array) });
    const s = surveyRepo(dir, { maxWalkFiles: 2 });
    expect(s.files).toEqual({ total: 2, truncated: true });
    expect(s.unknowns.join(" ")).toMatch(/not a git repository and has more than 2 files.*read only the first 2/i);
    expect(surveyRepo(dir).files).toEqual({ total: 4, truncated: false });
  });
});

// The survey reads the repo's own verification. Three things it missed: a package.json that a Windows
// editor saved with a byte order mark, the check registry under .verify (left out of the file list), and
// a formal skill named verify-<area>-formal, which it took for the e2e verify skill that drift tells apart.
describe("existing verification the survey reads", () => {
  const PKG = { name: "bom", private: true, scripts: { test: "node --test" }, devDependencies: { vitest: "^3" } };

  it("reads a package.json that starts with a byte order mark", () => {
    const repo = makeRepo({ "package.json": `﻿${JSON.stringify(PKG)}`, "test/a.test.js": "require('node:test')('a', () => {});\n" });
    const s = surveyRepo(repo);
    expect(s.commands.map((c) => c.command)).toContain("npm test");
    expect(s.testing.frameworks.map((f) => f.claim)).toContain("Vitest");
  });

  it("reports the Verify Anything check registry", () => {
    const repo = makeRepo({ "package.json": JSON.stringify(PKG), ".verify/checks.json": JSON.stringify({ version: 1, checks: [] }) });
    expect(surveyRepo(repo).verification).toContainEqual({ kind: "observed", claim: "Verify Anything check registry", evidence: [{ path: ".verify/checks.json" }] });
  });

  it("reads a verify-<area>-formal skill as a formal skill, not the e2e verify skill", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ ...PKG, dependencies: { react: "^19" } }),
      ".agents/skills/verify-locks-formal/SKILL.md": "---\nname: verify-locks-formal\n---\n# Model\n",
    });
    const s = surveyRepo(repo);
    const claims = s.verification.map((v) => v.claim);
    expect(claims).toContain("formal verification skill .agents/skills/verify-locks-formal");
    expect(claims.filter((c) => c.startsWith("verification skill "))).toEqual([]);
    const plan = planVerification(s);
    const e2e = plan.lanes.find((l) => l.lane === "e2e")!;
    expect(e2e.verdict).not.toBe("present");
    expect(e2e.targets).not.toContain(".agents/skills/verify-locks-formal");
    expect(plan.lanes.find((l) => l.lane === "formal")!.evidence.map((e) => e.path)).toContain(".agents/skills/verify-locks-formal/SKILL.md");
  });

  it("reads a verify-* skill a registered check outside the e2e lane names as that lane's skill", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ ...PKG, dependencies: { react: "^19" } }),
      ".agents/skills/verify-replay/SKILL.md": "---\nname: verify-replay\n---\n# Replay\n",
      ".agents/skills/verify-web/SKILL.md": "---\nname: verify-web\n---\n# Launch\n",
      ".verify/checks.json": JSON.stringify({ version: 1, checks: [{ id: "replay", lane: "determinism", command: "node replay.js", covers: [], skill: ".agents/skills/verify-replay" }] }),
    });
    const s = surveyRepo(repo);
    expect(s.verification).toContainEqual({
      kind: "observed",
      claim: "determinism verification skill .agents/skills/verify-replay",
      evidence: [{ path: ".agents/skills/verify-replay/SKILL.md" }, { path: ".verify/checks.json" }],
    });
    const plan = planVerification(s);
    expect(plan.lanes.find((l) => l.lane === "e2e")!.targets).toEqual([".agents/skills/verify-web"]);
  });

  it("keeps surveying when the registry's checks is not a list", () => {
    const repo = makeRepo({ "package.json": JSON.stringify(PKG), ".verify/checks.json": JSON.stringify({ version: 1, checks: {} }), ".agents/skills/verify-web/SKILL.md": "---\nname: verify-web\n---\n" });
    const s = surveyRepo(repo);
    expect(s.verification.map((v) => v.claim)).toContain("Verify Anything check registry");
    expect(s.verification.map((v) => v.claim)).toContain("verification skill .agents/skills/verify-web (no feature map)");
  });

  it.skipIf(process.platform === "win32")("matches a skill a check names through a .claude/skills link to its real folder", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ ...PKG, dependencies: { react: "^19" } }),
      ".agents/skills/verify-replay/SKILL.md": "---\nname: verify-replay\n---\n# Replay\n",
      ".verify/checks.json": JSON.stringify({ version: 1, checks: [{ id: "replay", lane: "determinism", command: "node replay.js", covers: [], skill: ".claude/skills/verify-replay/SKILL.md" }] }),
    });
    mkdirSync(join(repo, ".claude", "skills"), { recursive: true });
    symlinkSync("../../.agents/skills/verify-replay", join(repo, ".claude", "skills", "verify-replay"), "dir");
    const claims = surveyRepo(repo).verification.map((v) => v.claim);
    expect(claims).toContain("determinism verification skill .agents/skills/verify-replay");
    expect(claims.filter((c) => c.startsWith("verification skill "))).toEqual([]);
  });
});

describe("surfaces and pure code an Express app commonly has", () => {
  const express = (files: Record<string, string>): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "shop", scripts: { start: "node server.js" }, dependencies: { express: "^5.1.0" } }),
    "server.js": "const express=require('express');const app=express();app.use(express.static('public'));app.listen(3000);\n",
    ...files,
  });

  it("reads an interactive page in public/ as the web UI it serves, and plans a browser drive", () => {
    const repo = makeRepo(express({ "public/index.html": '<!doctype html><form><input name="name"><button>Checkout</button></form>\n' }));
    const survey = surveyRepo(repo);
    expect(survey.surfaces.find((s) => s.primary)?.kind).toBe("web-ui");
    expect(survey.surfaces.map((s) => s.kind)).toContain("api");
    const plan = planVerification(survey);
    const e2e = plan.lanes.find((l) => l.lane === "e2e")!;
    expect(e2e.tools.map((t) => t.name)).toContain("Playwright");
    expect(plan.lanes.find((l) => l.lane === "scenario")!.why).not.toBe("No visual surface.");
  });

  it("plans the page an API serves too, when the API stays primary", () => {
    const repo = makeRepo(express({ "public/index.html": '<!doctype html><form><input name="name"><button>Checkout</button></form>\n' }));
    const survey = surveyRepo(repo);
    // The same survey with the API picked as primary, as a repo with more API evidence would have it.
    const apiFirst: Survey = { ...survey, surfaces: survey.surfaces.map((s) => ({ ...s, primary: s.kind === "api" })) };
    const plan = planVerification(apiFirst);
    const scenario = plan.lanes.find((l) => l.lane === "scenario")!;
    expect(scenario.verdict).toBe("skip");
    expect(scenario.why).toBe("The primary surface is api. public/index.html is a page users see too; capture its named screens only if it must not drift visually.");
    expect(scenario.evidence.map((e) => e.path)).toEqual(["public/index.html"]);
    expect(plan.lanes.find((l) => l.lane === "e2e")!.tools.map((t) => t.name)).toContain("a browser drive of the page the app serves");
    // A web UI seen only in an example is not a page the product serves.
    const example: Survey = { ...apiFirst, surfaces: apiFirst.surfaces.map((s) => (s.kind === "web-ui" ? { ...s, claim: `${s.claim} (only in examples, test apps, or tooling)` } : s)) };
    expect(planVerification(example).lanes.find((l) => l.lane === "scenario")!.why).toBe("No visual surface.");
    expect(planVerification(example).lanes.find((l) => l.lane === "e2e")!.tools.map((t) => t.name)).not.toContain("a browser drive of the page the app serves");
    // A page with no controls is not counted.
    const placeholder = surveyRepo(makeRepo(express({ "public/index.html": "<p>It works.</p>\n" })));
    expect(placeholder.surfaces.find((s) => s.primary)?.kind).toBe("api");
    expect(planVerification(placeholder).lanes.find((l) => l.lane === "scenario")!.why).toBe("No visual surface.");
  });

  it("finds pure money code exported through module.exports or an export list, as it does for export function", () => {
    const body = "function tax(cents) { return Math.floor((cents * 725 + 5000) / 10000); }\nconst totals = (items) => items.reduce((s, i) => s + i.price * i.qty, 0);\nconst config = { rate: 725 };\n";
    for (const tail of ["module.exports = { tax, totals, config };\n", "exports.tax = tax;\nexports.totals = totals;\n", "export { tax, totals as sum, config };\n"]) {
      const repo = makeRepo(express({ "lib/cart.js": body + tail }));
      const survey = surveyRepo(repo);
      const hot = survey.hotspots.pure.find((h) => h.path === "lib/cart.js");
      expect(hot?.signals.map((s) => s.signal), tail).toEqual(["function tax", "function totals"]);
      expect(hot?.signals[0]?.line).toBe(1);
      const plan = planVerification(survey);
      expect(plan.lanes.find((l) => l.lane === "property")!.verdict, tail).toBe("recommended");
    }
    const inline = makeRepo(express({ "lib/cart.js": "exports.tax = function (cents) { return cents * 2; };\nmodule.exports.total = (a) => a;\n" }));
    expect(surveyRepo(inline).hotspots.pure.find((h) => h.path === "lib/cart.js")?.signals.map((s) => s.signal)).toEqual(["function tax", "function total"]);
    // Each file is read once for its declarations, so many exported values stay fast.
    const many = Array.from({ length: 10_000 }, (_, i) => `exports.c${i} = ${i};`).join("\n");
    const big = makeRepo(express({ "lib/consts.js": many + "\nfunction total(a) { return a; }\nexports.total = total;\n" }));
    const started = Date.now();
    expect(surveyRepo(big).hotspots.pure.find((h) => h.path === "lib/consts.js")?.signals.map((s) => s.signal)).toEqual(["function total"]);
    expect(Date.now() - started).toBeLessThan(3000);
    // Middleware and route handlers take a request and a response; they are not pure logic, whatever their name.
    const handlers = makeRepo(
      express({
        "src/middlewares/validate.js": "const validate = (schema) => (req, res, next) => next();\nmodule.exports = validate;\n",
        "src/middlewares/error.js": "const errorConverter = (err, req, res, next) => next(err);\nexport function parseHandler(req, res) { res.end(); }\nmodule.exports = { errorConverter };\n",
      }),
    );
    expect(surveyRepo(handlers).hotspots.pure).toEqual([]);
  });

  it("counts playwright-core as Playwright, so the plan does not ask to install it again", () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { dev: "vite" }, dependencies: { react: "^19" }, devDependencies: { vite: "^6", "playwright-core": "^1.50.0" } }),
      "index.html": "<div id=root></div>",
      "src/main.tsx": "export {};\n",
    });
    const plan = planVerification(surveyRepo(repo));
    const tools = plan.lanes.find((l) => l.lane === "e2e")!.tools;
    expect(tools.map((t) => t.name)).toContain("Playwright, already in the repo");
    expect(tools.map((t) => t.setup)).not.toContain("npm init playwright@latest");
  });
});

// readJson only checks that a package.json is JSON. A fixture in a repo that builds npm tooling may hold
// any value where a name, script, or bin should be a string, and the survey called string methods on it.
describe("a package.json whose fields have the wrong types", () => {
  const values = ["null", "42", "true", "[]", '{"a":1}'];
  const fixtures = values.flatMap((v) => [`{"scripts":{"test":${v}}}`, `{"bin":{"cli":${v}}}`, `{"bin":${v}}`, `{"name":${v},"bin":"cli.js"}`, `{"name":${v}}`, `{"scripts":${v}}`, `{"dependencies":${v}}`, `{"engines":${v}}`]);
  it.each(fixtures)("in a test fixture is skipped, and survey and plan still run: %s", (bad) => {
    const repo = makeRepo({
      "package.json": '{"name":"app","version":"1.0.0","scripts":{"test":"node --test"}}\n',
      "index.js": "console.log(1)\n",
      "test/fixtures/broken/package.json": bad + "\n",
      "test/fixtures/broken/cli.js": "#!/usr/bin/env node\n",
    });
    const survey = surveyRepo(repo);
    expect(survey.commands.map((c) => c.name)).toContain("test");
    expect(planToMarkdown(planVerification(survey))).toContain("## ");
  });

  it("is the root package.json, and the survey reads the fields that have the right types", () => {
    const repo = makeRepo({
      "package.json": '{"name":7,"version":"1.0.0","bin":{"good":"cli.js","bad":null},"scripts":{"test":"node --test","lint":false}}\n',
      "cli.js": "#!/usr/bin/env node\n",
    });
    const survey = surveyRepo(repo);
    expect(survey.commands.map((c) => c.name)).toEqual(expect.arrayContaining(["test", "bin:good"]));
    expect(survey.commands.map((c) => c.name)).not.toContain("lint");
  });
});
