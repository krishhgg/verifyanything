import { AUX_ONLY, appSlug, GATE_SCRIPT, hasWordStarting } from "./survey.js";
import { join } from "node:path";
import { ensureVerifyDir, verifyLink, writeFileAtomic } from "./evidence.js";
import { KANI_INSTALL, ownFolderInstall, pipInstall, QUINT_INSTALL } from "./installs.js";
import type { Evidence, Lane, Survey, SurfaceKind } from "./types.js";

export interface ToolChoice {
  name: string;
  why: string;
  setup?: string;
  docs?: string;
}

export interface LaneRecommendation {
  lane: Lane;
  title: string;
  verdict: "present" | "recommended" | "optional" | "skip";
  why: string;
  evidence: Evidence[];
  targets: string[];
  tools: ToolChoice[];
  steps: string[];
  doneWhen: string[];
}

export interface VerificationPlan {
  repo: string;
  name: string;
  slug: string;
  head?: string;
  primarySurface?: SurfaceKind;
  summary: string;
  order: Lane[];
  lanes: LaneRecommendation[];
  proofBar: string[];
  rulesSection: string;
  unknowns: string[];
}

const PROOF_BAR = [
  "A check counts only after you have seen it fail on a broken version of the code (`va can-fail`). A check that has never failed proves nothing.",
  "Proof comes from the real user path: screenshots, video, terminal transcripts, response bodies, and the side effects a user would see (files, rows, messages). Internal setters and test-only endpoints do not count.",
  "Check against something the agent did not write: a reference doc, test vectors, a standard library oracle, or a recorded baseline.",
  "Say what was not verified. A pass covers the examples, bound, or model it ran, never more.",
  "Coverage percentage is a hint, never a gate. It counts lines that ran, not behavior that something checked.",
];

const PROPERTY_TOOLS: Record<string, ToolChoice> = {
  TypeScript: { name: "fast-check", why: "property-based testing for TypeScript and JavaScript", setup: "npm i -D fast-check", docs: "https://fast-check.dev" },
  JavaScript: { name: "fast-check", why: "property-based testing for JavaScript", setup: "npm i -D fast-check", docs: "https://fast-check.dev" },
  Python: { name: "Hypothesis", why: "property-based testing for Python, works inside pytest", setup: pipInstall("hypothesis"), docs: "https://hypothesis.readthedocs.io" },
  Rust: { name: "proptest", why: "property-based testing with shrinking for Rust", setup: "cargo add --dev proptest", docs: "https://proptest-rs.github.io/proptest/" },
  Go: { name: "rapid", why: "property-based testing with shrinking for Go", setup: "go get pgregory.net/rapid", docs: "https://pkg.go.dev/pgregory.net/rapid" },
  Swift: { name: "Swift Testing parameterized tests over generated inputs", why: "no mainstream Swift property library is maintained; generate inputs with a seeded generator and run them as arguments", docs: "https://developer.apple.com/documentation/testing" },
  Java: { name: "jqwik", why: "property-based testing on JUnit 5", setup: "add net.jqwik:jqwik as a test dependency", docs: "https://jqwik.net" },
  Kotlin: { name: "Kotest property testing", why: "property-based testing for Kotlin", docs: "https://kotest.io/docs/proptest/property-based-testing.html" },
  "C#": { name: "FsCheck", why: "property-based testing for .NET", docs: "https://fscheck.github.io/FsCheck/" },
  Elixir: { name: "StreamData", why: "property-based testing for Elixir", docs: "https://hexdocs.pm/stream_data" },
  Ruby: { name: "prop_check", why: "property-based testing for Ruby", docs: "https://github.com/Qqwy/ruby-prop_check" },
  Haskell: { name: "QuickCheck", why: "the original property-based testing library", docs: "https://hackage.haskell.org/package/QuickCheck" },
  Scala: { name: "ScalaCheck", why: "property-based testing for Scala", docs: "https://scalacheck.org" },
};

const MUTATION_TOOLS: Record<string, ToolChoice & { match: RegExp }> = {
  TypeScript: { name: "Stryker", match: /\bStryker\b(?!\.NET|4s)/i, why: "mutation testing for TypeScript and JavaScript; mutates changed code (`--incremental`) to find gaps tests miss", setup: "add @stryker-mutator/core as a dev dependency", docs: "https://stryker-mutator.io/" },
  JavaScript: { name: "Stryker", match: /\bStryker\b(?!\.NET|4s)/i, why: "mutation testing for JavaScript; mutates changed code (`--incremental`) to find gaps tests miss", setup: "add @stryker-mutator/core as a dev dependency", docs: "https://stryker-mutator.io/" },
  Python: { name: "mutmut", match: /\bmutmut\b/i, why: "mutation testing for Python; mutates changed code to find tests that never fail", setup: pipInstall("mutmut"), docs: "https://github.com/boxed/mutmut" },
  Rust: { name: "cargo-mutants", match: /\bcargo-mutants\b/i, why: "mutation testing for Rust; supports `--in-diff` to mutate only changed lines", setup: "(cd ~ && cargo install --locked cargo-mutants)", docs: "https://mutants.rs/" },
  Java: { name: "PIT", match: /\bPIT\b/, why: "mutation testing for Java and the JVM", setup: "add org.pitest:pitest-maven or info.solidsoft.pitest", docs: "https://pitest.org/" },
  Kotlin: { name: "PIT", match: /\bPIT\b/, why: "mutation testing for Kotlin and the JVM", setup: "add info.solidsoft.pitest to Gradle", docs: "https://pitest.org/" },
  "C#": { name: "Stryker.NET", match: /\bStryker\.NET\b/i, why: "mutation testing for C# and .NET", docs: "https://stryker-mutator.io/docs/stryker-net/introduction/" },
  Scala: { name: "Stryker4s", match: /\bStryker4s\b/i, why: "mutation testing for Scala", docs: "https://stryker-mutator.io/docs/stryker4s/getting-started/" },
};

const TLA: ToolChoice = {
  name: "TLA+ with the TLC model checker",
  why: "visits every reachable state of a small model and returns the exact sequence of steps that breaks a rule; the default for ordering, retry, and crash bugs in any language",
  setup: "va formal specs (downloads pinned tla2tools.jar and runs TLC with Java 11+ or Docker)",
  docs: "https://lamport.azurewebsites.net/tla/tla.html",
};

function primaryLanguage(survey: Survey): string | undefined {
  const order = survey.languages.filter((l) => !["TLA+", "Lean", "Dafny", "Quint", "Alloy", "Vue", "Svelte", "Astro"].includes(l.name));
  return order[0]?.name;
}

function has(survey: Survey, re: RegExp): boolean {
  return survey.frameworks.some((f) => re.test(f.claim)) || survey.testing.frameworks.some((f) => re.test(f.claim)) || survey.verification.some((f) => re.test(f.claim));
}

function verifySkillDir(survey: Survey): string | undefined {
  const fact = survey.verification.find((f) => f.claim.startsWith("verification skill "));
  return fact?.evidence[0]?.path.replace(/\/SKILL\.md$/, "");
}

/**
 * The command for the first purpose that has one: a root package script first, then a root tool's command such as
 * `go test ./...` or `make test`, then a nested package's script, which runs in a subshell from its own folder.
 */
function firstCommand(survey: Survey, purposes: string[]): string | undefined {
  const nested = (c: Survey["commands"][number]): boolean => c.command.startsWith("(cd ");
  for (const p of purposes) {
    const of = survey.commands.filter((x) => x.purpose === p);
    const c = of.find((x) => !x.name.includes(":") && !nested(x)) ?? of.find((x) => !nested(x)) ?? of[0];
    if (c) return c.command;
  }
  return undefined;
}

/** More covers than this make a long command; past it the suite covers every file instead. */
const UNIT_COVERS_MAX = 12;

/** A word every shell passes as it is: bash, zsh, PowerShell, and cmd.exe. */
const BARE_WORD = /^[A-Za-z0-9_./:=+-]+$/;
/** Text that means nothing inside double quotes to bash, zsh, PowerShell, or cmd.exe. */
const PLAIN_IN_DOUBLE_QUOTES = /^[A-Za-z0-9_./:=@+,() &'*-]+$/;

/**
 * The unit lane's first step. Its `va checks add` command runs as written when pasted into bash, zsh, PowerShell, or
 * cmd.exe: the covers and any test command that is not plain words go in double quotes, and a test command that a
 * shell would act on even there is named, not pasted.
 */
function unitRegisterStep(survey: Survey, testCmd: string | undefined, hasTests: boolean): string {
  if (!testCmd) return "Add a test runner and a single smoke test, then register it with `va checks add`.";
  // "**" rather than no --covers: va checks add without --covers keeps the covers of a check that already exists.
  const exact = survey.codeGlobs.length > 0 && survey.codeGlobs.length <= UNIT_COVERS_MAX;
  const covers = exact ? survey.codeGlobs : ["**"];
  const scope = exact
    ? "The covers are every folder and root file except docs, images, and licenses, so `va affected --run` runs it when code, tests, or config change."
    : 'The cover "**" matches every file, so `va affected --run` runs it on every change.';
  const first = hasTests ? "Register the suite" : `Add a first test and see it pass with \`${testCmd}\`, then register the suite`;
  const add = `va checks add unit --lane unit --covers "${covers.join(",")}" -- `;
  // va runs a command given as one argument in a shell, so a subshell or && can go whole.
  const command = testCmd.split(" ").every((w) => BARE_WORD.test(w)) ? testCmd : PLAIN_IN_DOUBLE_QUOTES.test(testCmd) ? `"${testCmd}"` : undefined;
  if (command) return `${first}: \`${add}${command}\`. ${scope}`;
  return `${first}: \`${add}<command>\`, where <command> is \`${testCmd}\` quoted for your shell as one argument. ${scope}`;
}

/**
 * Installs a drive tool in tests/e2e, apart from the product's dependencies, as the skill does: npm runs in
 * a new temp folder, so no file in the repo can choose the package or run code.
 */
function ownFolder(pkg: string): string {
  return ownFolderInstall([pkg]);
}

function e2eTools(survey: Survey, surface: SurfaceKind | undefined): ToolChoice[] {
  const hasPlaywright = has(survey, /Playwright/);
  const hasE2E = has(survey, /e2e \(TesterArmy\)/);
  const hasCypress = has(survey, /Cypress/);
  const tools: ToolChoice[] = [];
  switch (surface) {
    case "web-ui":
    case "game":
    case "extension":
      if (hasE2E) tools.push({ name: "e2e (TesterArmy), already in the repo", why: "the repo already drives the app with it; build the verify skill on top" });
      if (hasPlaywright) tools.push({ name: "Playwright, already in the repo", why: "existing specs hold the selectors, seeds, and sign-in steps; reuse them" });
      if (hasCypress) tools.push({ name: "Cypress, already in the repo", why: "existing specs hold the selectors and fixtures; reuse them" });
      if (!hasE2E) tools.push({ name: "e2e (TesterArmy)", why: "plain-English agent steps plus exact assertions, an MCP server for live driving, and recordings that replay in CI with no model call", setup: `${ownFolder("e2e")}, then tests/e2e/node_modules/.bin/e2e init`, docs: "https://github.com/e2e-inc/e2e" });
      if (!hasPlaywright) tools.push({ name: "Playwright", why: "scripted browser driving with screenshots, video, and traces; no model needed", setup: `${ownFolder("playwright")}, then node tests/e2e/node_modules/playwright/cli.js install chromium`, docs: "https://playwright.dev" });
      if (surface === "game") tools.push({ name: "a test harness page", why: "a canvas has no accessible names to click; expose pause, step one frame, place an entity, set a seed, and read a state hash from a debug route such as /?harness" });
      if (surface === "extension") tools.push({ name: "Playwright with a persistent context loading the unpacked extension", why: "extensions only load in a persistent Chromium context", docs: "https://playwright.dev/docs/chrome-extensions" });
      break;
    case "api":
      tools.push({ name: "HTTP requests against the running service", why: "drive the real endpoints with curl or fetch and keep request, response, and the side effect in the database or queue" });
      tools.push({ name: "e2e (TesterArmy) web() target", why: "starts the service from app.command, waits for the port, and runs fetch-based tests that stop it afterwards", docs: "https://github.com/e2e-inc/e2e" });
      break;
    case "mcp":
      tools.push({
        name: "an MCP client over stdio",
        why: "start the server with its launch command, list its tools, and call each one with real arguments the way an agent would, keeping every request and response; in TypeScript the SDK's Client with StdioClientTransport, in Python the SDK's ClientSession with stdio_client",
        docs: "https://modelcontextprotocol.io/docs/develop/build-client",
      });
      tools.push({
        name: "MCP Inspector CLI",
        why: "lists and calls the server's tools from the shell with no code: tests/e2e/node_modules/.bin/mcp-inspector --cli <launch command> --method tools/list, then --method tools/call --tool-name <tool> --tool-arg key=value",
        setup: ownFolder("@modelcontextprotocol/inspector"),
        docs: "https://github.com/modelcontextprotocol/inspector",
      });
      break;
    case "cli":
      tools.push({ name: "a PTY or tmux session per drive", why: "run the built binary the way a user does and keep the command, stdout, stderr, exit code, and files it wrote" });
      tools.push({ name: "asciinema or a saved transcript", why: "a replayable recording of the terminal session for the PR", docs: "https://asciinema.org" });
      break;
    case "desktop":
      if (has(survey, /Electron/)) tools.push({ name: "Playwright's Electron support", why: "launches the Electron app and drives its windows like web pages", docs: "https://playwright.dev/docs/api/class-electron" });
      if (has(survey, /Tauri/)) tools.push({ name: "tauri-driver (WebDriver)", why: "drives a Tauri app's webview", docs: "https://v2.tauri.app/develop/tests/webdriver/" });
      if (has(survey, /macOS|AppKit|Xcode/) || survey.surfaces.some((s) => s.kind === "desktop" && /macOS/.test(s.claim))) {
        tools.push({ name: "XCUITest or AppleScript with the accessibility API, plus screencapture", why: "drives a native macOS app and saves screenshots and screen recordings; TesterArmy e2e has no native desktop engine yet" });
        tools.push({ name: "a throwaway macOS VM (Tart or UTM)", why: "apps that change system settings get proven on a machine you can throw away, not your own", docs: "https://tart.run" });
      }
      if (tools.length === 0) tools.push({ name: "the platform's accessibility API plus screen capture", why: "native desktop apps need an OS-level driver" });
      break;
    case "mobile":
      tools.push({ name: "e2e (TesterArmy) mobile engine", why: "drives iOS and Android apps with the same test API as web", setup: `${ownFolder("e2e")}, then tests/e2e/node_modules/.bin/e2e init (choose mobile)`, docs: "https://github.com/e2e-inc/e2e" });
      tools.push({ name: "Maestro", why: "YAML flows for iOS and Android simulators", docs: "https://maestro.mobile.dev" });
      break;
    case "library":
      tools.push({ name: "a consumer project", why: "install the built package into a scratch project and call the public API the way a user would; the examples/ directory is a good start" });
      break;
    default:
      tools.push({ name: "whatever starts and drives the main entry point", why: "the survey could not tell what a user touches" });
  }
  return tools;
}

function formalTools(survey: Survey, lang: string | undefined): ToolChoice[] {
  const tools: ToolChoice[] = [TLA];
  if (lang === "Rust") {
    tools.push({ name: "Kani", why: "checks the real Rust code for every input up to a bound: overflow, panics, unsafe memory, and assertions", setup: KANI_INSTALL, docs: "https://model-checking.github.io/kani/" });
    tools.push({ name: "Verus", why: "verifies functional correctness of Rust code for every input (unbounded) using SMT-backed specs directly in Rust", docs: "https://verus-lang.github.io/verus/guide/" });
    tools.push({ name: "loom", why: "runs a concurrent Rust test under every interleaving the memory model allows", docs: "https://docs.rs/loom" });
  }
  if (lang === "C" || lang === "C++") tools.push({ name: "CBMC", why: "bounded model checking of C code for memory safety and assertions", docs: "https://www.cprover.org/cbmc/" });
  if (lang === "Python") tools.push({ name: "CrossHair", why: "checks Python contracts and type hints with an SMT solver on the real code", setup: pipInstall("crosshair-tool"), docs: "https://crosshair.readthedocs.io" });
  tools.push({ name: "Quint", why: "TLA+ semantics with TypeScript-like syntax and a simulator; easier for teams new to formal methods", setup: QUINT_INSTALL, docs: "https://quint-lang.org" });
  tools.push({ name: "Lean 4", why: "a proof that holds at every size, when a bounded check is not enough; the checker decides whether each step is valid", setup: "curl https://elan.lean-lang.org/elan-init.sh -sSf | sh", docs: "https://lean-lang.org" });
  return tools;
}

export function planVerification(survey: Survey): VerificationPlan {
  const primary = survey.surfaces.find((s) => s.primary)?.kind;
  const lang = primaryLanguage(survey);
  const slug = appSlug(survey.name);
  const lanes: LaneRecommendation[] = [];
  const testCmd = firstCommand(survey, ["test"]);
  const devCmd = firstCommand(survey, ["dev", "start"]);
  const launch = survey.commands.find((c) => c.purpose === "launch");
  const existingSkill = verifySkillDir(survey);
  const skillDir = existingSkill ?? `.agents/skills/verify-${slug}`;
  const isGame = survey.surfaces.some((s) => s.kind === "game");
  // A page users see next to another primary surface, such as the public/index.html an Express API serves.
  // An HTML entry page with no controls is left out: it is often a placeholder or a docs page.
  // One seen only in examples, test apps, or tooling is not a page the product serves.
  const page = primary === "web-ui" ? undefined : survey.surfaces.find((s) => s.kind === "web-ui" && s.claim !== "HTML entry page" && !s.claim.endsWith(AUX_ONLY));
  const pagePath = page?.evidence[0]?.path ?? "a page";

  // Rules
  const rulesWithVerification = survey.agentRules.filter((r) => r.mentionsVerification);
  lanes.push({
    lane: "rules",
    title: "Repo rules every agent reads first",
    verdict: rulesWithVerification.length ? "present" : "recommended",
    why: rulesWithVerification.length
      ? `${rulesWithVerification.map((r) => r.path).join(", ")} already talks about verification. Check that it names the commands, the verify skill, and the evidence a PR must carry.`
      : survey.agentRules.length
        ? `${survey.agentRules.map((r) => r.path).join(", ")} exists but says nothing about verification, so a fresh agent will not know what proof to bring back.`
        : "There is no AGENTS.md. A fresh agent has no way to learn how this repo is verified, so it will not bring back proof.",
    evidence: survey.agentRules.map((r) => ({ path: r.path })),
    targets: ["AGENTS.md"],
    tools: [{ name: "AGENTS.md", why: "Codex, Cursor, and most agents read it first; Claude Code reads CLAUDE.md and Gemini CLI reads GEMINI.md, both of which can import it with @AGENTS.md" }],
    steps: [
      "Add a Verification section to AGENTS.md. Start from the draft in rulesSection and keep only commands that exist. Put ./verify.sh first once the repo has it, and keep the line that says how to install va.",
      "Name the hard rules: every PR carries proof (screenshots, video, or transcripts), new checks must be seen failing first, and the PR body says what was not verified.",
      survey.agentRules.some((r) => r.path === "CLAUDE.md") ? "Make sure CLAUDE.md points at AGENTS.md so both agents follow the same rules." : "If the team uses Claude Code, add a CLAUDE.md containing @AGENTS.md.",
      survey.agentRules.some((r) => r.path === "GEMINI.md") ? "Make sure GEMINI.md points at AGENTS.md so Gemini CLI follows the same rules." : "If the team uses Gemini CLI, add a GEMINI.md containing @AGENTS.md.",
    ],
    doneWhen: ["A fresh agent with no context can read AGENTS.md and know which commands prove a change and what evidence the PR needs."],
  });

  // E2E
  const e2eVerdict: LaneRecommendation["verdict"] = existingSkill ? "present" : primary === "library" ? "optional" : primary ? "recommended" : "optional";
  lanes.push({
    lane: "e2e",
    title: "Drive the real app the way a user does",
    verdict: e2eVerdict,
    why: existingSkill
      ? `${existingSkill} already exists. Keep its feature map honest with the maintenance pass and use it to prove every UI change.`
      : primary
        ? `The primary surface is ${primary}. Unit tests cannot show that a user can reach a feature and see the right result; a verify skill that launches and drives the app can, and it brings back screenshots, video, or transcripts.`
        : "The survey could not find the user-facing surface. Find the entry point first.",
    evidence: [...(survey.verification.find((f) => f.claim.startsWith("verification skill "))?.evidence ?? []), ...(survey.surfaces.find((s) => s.primary)?.evidence ?? [])],
    targets: [skillDir],
    tools: [
      ...e2eTools(survey, primary),
      ...(page
        ? [{ name: "a browser drive of the page the app serves", why: `${pagePath} is a page users touch too: drive it with Playwright, and check its controls with the skill's on-screen helper (scripts/onscreen.mjs)`, docs: "https://playwright.dev" }]
        : []),
    ],
    steps: existingSkill
      ? [
          `Read ${existingSkill}/SKILL.md and run its Doctor step.`,
          "Run `va drift` to see whether the app changed under the feature map, then follow the maintenance reference for each stale feature.",
          "Drive one mapped feature end to end and keep the evidence.",
        ]
      : [
          "Interview the repo, not the user: what a user touches, how it launches from an empty data dir, what can drive it, what evidence it leaves, and whether two instances can run side by side.",
          `If the checkout does not build or start, fix that or report it precisely first.${devCmd ? ` The dev command looks like \`${devCmd}\`.` : launch ? ` It launches with \`${launch.command}\` (${launch.source}).` : ""}`,
          `Write ${skillDir}/SKILL.md with frontmatter and the sections Launch, Doctor, Drive, Evidence, Cleanup, and Helpers, each using this repo's real commands and selectors.`,
          `Seed ${skillDir}/features/ with a README index and one file per top feature (3 to 5), each with Sub-features, How to get to it (user POV), Driving it with <harness>, and Gotchas.`,
          "Prove the skill once: launch, doctor, drive one feature, capture evidence, clean up, and confirm the evidence survived cleanup.",
          "Register any scripted drive (a smoke spec, a replay) with `va checks add` and verify stability with `va run --check <id> --repeat 3` so later agents run a non-flaky check.",
        ],
    doneWhen: [
      "The generated skill ran end to end once from a cold start.",
      "One mapped feature was driven through the real user path, with screenshots, video, or a transcript saved.",
      "The evidence still exists after Cleanup ran.",
    ],
  });

  // Unit
  const hasTests = survey.testing.testFiles > 0;
  const langMutation = lang ? MUTATION_TOOLS[lang] : undefined;
  const isMutationClaim = (claim: string): boolean => /\bmutation testing\b/i.test(claim);
  const allDetectedMutation = [
    ...survey.testing.frameworks.filter((f) => isMutationClaim(f.claim)),
    ...survey.verification.filter((f) => isMutationClaim(f.claim)),
  ];
  const matchedMutation = langMutation
    ? allDetectedMutation.find((f) => langMutation.match.test(f.claim))
    : lang === undefined
      ? allDetectedMutation[0]
      : undefined;
  const unitTools: ToolChoice[] = survey.testing.frameworks
    .filter((f) => !isMutationClaim(f.claim))
    .slice(0, 4)
    .map((f) => ({ name: f.claim, why: "already used in this repo" }));
  if (matchedMutation) {
    unitTools.push({ name: matchedMutation.claim, why: "already used in this repo" });
  } else if (langMutation) {
    const { match: _m, ...toolChoice } = langMutation;
    unitTools.push(toolChoice);
  }
  const mutationName = matchedMutation
    ? matchedMutation.claim.replace(/\s*\(mutation testing\)|\s+\bmutation testing$/i, "")
    : langMutation?.name;
  lanes.push({
    lane: "unit",
    title: "Tests that check examples",
    verdict: hasTests ? "present" : "recommended",
    why: hasTests
      ? `${survey.testing.testFiles} test files found${testCmd ? ` and \`${testCmd}\` runs them` : ""}. Tests check the examples someone picked; they say nothing about the inputs nobody tried.`
      : "No tests found. Add the language's standard runner and one test per bug you fix, written to fail first.",
    evidence: survey.testing.sampleTestFiles.slice(0, 3).map((path) => ({ path })),
    targets: survey.testing.sampleTestFiles.slice(0, 3),
    tools: unitTools,
    steps: [
      unitRegisterStep(survey, testCmd, hasTests),
      "For every bug fix, write the regression test first and confirm it fails on the unfixed code (`va can-fail --against <base>`).",
      ...(mutationName
        ? [`Optionally run ${mutationName} on changed files to find bugs your tests miss, then turn real gaps into fail-first tests (\`va can-fail\`). Never gate on a mutation score.`]
        : []),
      "Do not gate on coverage percentage.",
    ],
    doneWhen: ["The suite is registered as a check and has been seen failing on a planted break."],
  });

  // Determinism
  const nd = survey.hotspots.nondeterminism;
  const replayTests = survey.verification.find((f) => /determinism|replay/.test(f.claim));
  const fakeClock = survey.verification.find((f) => f.claim.startsWith("tests control the clock"));
  const determinismPresent = replayTests || Boolean(fakeClock);
  lanes.push({
    lane: "determinism",
    title: "Make every run repeatable",
    verdict: determinismPresent ? "present" : isGame && nd.length ? "recommended" : nd.length >= 3 ? "optional" : "skip",
    why: replayTests
      ? "The repo already has determinism or replay tests. Confirm they compare state at every step, not only the final result."
      : fakeClock
        ? `Tests already control the clock (${fakeClock.evidence[0]?.path}). Check that every time-dependent path takes the injected clock, and add a seeded replay where the order of events matters.`
        : isGame && nd.length
        ? "This is a game or simulation and its core reads random numbers or the wall clock. Without determinism, \"it glitched once\" cannot become \"frame 160, seed 2, here is the state\"."
        : nd.length
          ? "Some source files read random numbers or the clock. If any of them feed logic you need to replay (simulations, schedulers, generated output), route them through a seed and an injected clock."
          : "No randomness or clock reads found in source files.",
    evidence: [...(replayTests?.evidence ?? []), ...(fakeClock?.evidence ?? []), ...nd.slice(0, 4).map((h) => ({ path: h.path, line: h.signals[0]?.line, note: h.signals.map((s) => s.signal).join(", ") }))],
    targets: nd.slice(0, 5).map((h) => h.path),
    tools: [
      { name: "a seeded RNG and an injected clock", why: "replace Math.random and Date.now (or the language equivalent) in core logic so a seed and a tick count fully decide the result" },
      { name: "a state hash per step", why: "hash the full state after every frame or step and compare across runs and runtimes; the first differing step pinpoints the bug" },
      { name: "va same", why: "runs a command several times (or several commands, such as Node and a browser) and diffs the output", setup: "va same --times 3 -- <replay command>" },
    ],
    steps: [
      "List every source of randomness, time, and engine-dependent math in the core (the evidence above is a start).",
      "Route randomness through one seeded generator and time through a tick counter or injected clock. Ban the raw calls in AGENTS.md.",
      isGame ? "If the game runs in more than one runtime (Node tests and the browser), avoid engine-dependent math such as Math.sin in the simulation, or use a deterministic implementation." : "Keep I/O and wall-clock reads at the edges, outside the logic you replay.",
      "Write a replay test that runs a fixed scenario with a fixed seed and prints a hash per step; prove it with `va same` and register it. For refactors, compare against the base commit with `va same --against <ref> -- <cmd>`.",
      "Plant a Math.random (or a clock read) in the core and confirm the replay check fails (`va can-fail`).",
    ],
    doneWhen: ["The replay check prints identical hashes across runs and runtimes, and fails when nondeterminism is planted."],
  });

  // Property
  const pure = survey.hotspots.pure;
  const propertyFacts = survey.testing.frameworks.filter((f) => /property-based/.test(f.claim));
  const propertyPresent = propertyFacts.length > 0;
  // Money, dates, parsers, and physics are where unpicked inputs hurt most.
  // Whole words: checkForUpdate is not date logic and syntax.ts is not tax logic.
  const HIGH_VALUE = ["physics", "knockback", "damage", "money", "currency", "price", "pricing", "billing", "tax", "discount", "coupon", "cart", "total", "subtotal", "date", "calendar", "parse", "codec", "semver"];
  const highValuePure = pure.some((h) => hasWordStarting(h.path, HIGH_VALUE) || h.signals.some((s) => hasWordStarting(s.signal, HIGH_VALUE)));
  // Stateful modules (state machines, caches, stores, queues, sessions) fail on sequences of calls rather than single inputs.
  // Match "state"/"states" as exact words (not prefixes like "stateless" or "statement").
  const STATEFUL_PREFIXES = ["cache", "store", "queue", "session", "pool", "buffer", "ledger", "stateful", "statemachine", "fsm", "undo", "history", "registry"];
  const hasStatefulName = (p: string): boolean => {
    if (hasWordStarting(p, STATEFUL_PREFIXES)) return true;
    const words = p
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    return words.some((w) => w === "state" || w === "states");
  };
  const statefulByPath = new Map<string, Survey["hotspots"]["formal"][number]>();
  for (const h of survey.hotspots.formal) {
    if (h.signals.some((s) => s.signal === "state machine" || s.signal === "channels and queues") || hasStatefulName(h.path)) {
      statefulByPath.set(h.path, h);
    }
  }
  for (const h of [...pure, ...nd]) {
    if (hasStatefulName(h.path) && !statefulByPath.has(h.path)) statefulByPath.set(h.path, h);
  }
  const statefulHotspots = [...statefulByPath.values()];
  const statefulNames = statefulHotspots.slice(0, 3).map((h) => h.path).join(", ");
  const statefulStep =
    lang === "TypeScript" || lang === "JavaScript"
      ? `For stateful modules (${statefulNames}), add stateful/model-based property tests (fast-check \`fc.commands\` with \`modelRun\` or \`asyncModelRun\`/\`scheduledModelRun\` for races) comparing operation sequences against a simple reference model.`
      : lang === "Python"
        ? `For stateful modules (${statefulNames}), add stateful property tests (Hypothesis \`RuleBasedStateMachine\`) running generated operation sequences and checking invariants after every step.`
        : `For stateful modules (${statefulNames}), add stateful/model-based property tests that run generated sequences of operations against a simple reference model and check invariants after every step.`;
  const propTool = (lang ? PROPERTY_TOOLS[lang] : undefined) ?? PROPERTY_TOOLS.TypeScript!;
  const propTargets = [...new Set([...pure.map((h) => h.path), ...statefulHotspots.map((h) => h.path)])].slice(0, 5);
  lanes.push({
    lane: "property",
    title: "Throw thousands of generated inputs at pure logic",
    verdict: propertyPresent ? "present" : pure.length >= 2 || highValuePure ? "recommended" : pure.length || statefulHotspots.length ? "optional" : "skip",
    why: propertyPresent
      ? "Property-based tests already exist. Check that each one compares against an oracle the agent did not write, and that it has been seen failing."
      : pure.length && statefulHotspots.length
        ? `Parsers, math, date, and conversion code fail on inputs nobody picked (1900 is not a leap year), and stateful hotspots (${statefulNames}) fail on sequences of calls. Property tests check single-call rules and stateful command sequences against a simple model.`
        : pure.length
          ? "Parsers, math, date, and conversion code fail on inputs nobody picked (1900 is not a leap year). A property test states a rule and checks it against thousands of generated inputs."
          : statefulHotspots.length
            ? `Stateful hotspots (${statefulNames}) can fail on sequences of calls (caches, stores, queues, state machines). Stateful/model-based property tests run generated command sequences against a simple reference model and check invariants after every step.`
            : "No parsers, math, or conversion modules stood out.",
    evidence: [
      ...propertyFacts.flatMap((f) => f.evidence.map((e) => ({ ...e, note: e.note ?? f.claim }))).slice(0, 3),
      ...pure.slice(0, 4).map((h) => ({ path: h.path, line: h.signals[0]?.line, note: h.signals.map((s) => s.signal).slice(0, 3).join(", ") })),
      ...statefulHotspots
        .filter((h) => !pure.slice(0, 4).some((p) => p.path === h.path))
        .slice(0, 3)
        .map((h) => ({ path: h.path, line: h.signals[0]?.line, note: h.signals.map((s) => s.signal).slice(0, 3).join(", ") || "stateful hotspot" })),
    ],
    targets: propTargets,
    tools: [propTool],
    steps: [
      "Pick functions whose rule you can state in one sentence: round trips (decode(encode(x)) == x), agreement with an oracle (a standard library, a reference implementation), invariants (sorting twice equals sorting once), or bounds.",
      ...(statefulHotspots.length ? [statefulStep] : []),
      "Prefer an oracle the agent did not write. Writing the rule from the implementation proves nothing.",
      "Write the property, run it, and keep the shrunk counterexample of any failure as a regular test.",
      "Plant a bug in the function (an off-by-one, a missing branch) and confirm the property catches it (`va can-fail`).",
      "The property library joins the repo's own test dependencies, so its install reads the repo's .npmrc, package files, or .cargo/config.toml, as installing the rest of them does. Install it only in a repo whose tests you would run.",
    ],
    doneWhen: ["Each property ran thousands of cases, was seen failing on a planted bug, and is registered as a check."],
  });

  // Reference: a game is not enough on its own; its rules may be its own. Cited specs and money, date, physics,
  // and parsing code are.
  const specs = survey.frameworks.find((f) => f.claim.startsWith("cites published specs"));
  // SQL a tool generates has a right answer outside the code: what each database accepts.
  const referenceFiles = pure.filter((h) => hasWordStarting(h.path, ["physics", "knockback", "damage", "money", "currency", "price", "date", "calendar", "parse", "codec", "semver", "sql"])).map((h) => h.path);
  const needsReference = Boolean(specs) || referenceFiles.length > 0;
  lanes.push({
    lane: "reference",
    title: "Check against something the agent did not write",
    verdict: needsReference ? "recommended" : "optional",
    why: specs
      ? `The code cites outside specs (${specs.claim.replace(/^cites published specs \((.*)\)$/, "$1")}). Take test vectors from those specs, not values worked out from the code; otherwise the test only checks that the code agrees with itself.`
      : needsReference
        ? "Some logic here has a right answer that lives outside the code (physics numbers, money rounding, date rules, a file format). If the agent writes both the code and the expected values, the test only checks that it agrees with itself."
        : "Useful wherever a spec, standard, or upstream implementation defines the right answer.",
    evidence: specs?.evidence ?? [],
    targets: [...new Set([...(specs?.evidence.map((e) => e.path) ?? []), ...referenceFiles])].slice(0, 5),
    tools: [
      { name: "a reference doc with source links", why: "each number or rule cites where it came from, so a reviewer can check it" },
      { name: "test vectors", why: "inputs and expected outputs taken from the spec or the reference implementation, matched by unit tests to a stated tolerance" },
    ],
    steps: [
      "Write docs/reference/<area>.md listing each rule or constant with a source link.",
      "Save test vectors from the source (spec tables, upstream test suites, recorded outputs) and have unit tests match them.",
      "Plant a wrong constant and confirm the vectors catch it.",
    ],
    doneWhen: ["The code's answers match vectors that came from outside the repo, and the agent cannot change the expected values without changing a cited source."],
  });

  // Formal
  const formalHot = survey.hotspots.formal;
  // Require actual formal specs, proof harnesses, or a formal verification skill for "present" (a bare Cargo.toml dependency alone is not a check).
  const formalFacts = survey.verification.filter((f) => /TLA\+|Quint|Lean|Dafny|Alloy|Isabelle|Kani proof|Verus formal proofs|formal verification skill/.test(f.claim));
  const formalPresent = formalFacts.length > 0;
  const strongFormal = formalHot.filter((h) => h.score >= 14);
  lanes.push({
    lane: "formal",
    title: "Check every ordering in a model",
    verdict: formalPresent ? "present" : strongFormal.length ? "recommended" : formalHot.length ? "optional" : "skip",
    why: formalPresent
      ? "Formal checks already exist. Confirm each records the code it covers and a sync commit, and run `va drift` after merges."
      : formalHot.length
        ? "This code has locks, retries, queues, state machines, money, crash recovery, or privileged system calls. Those bugs live in orderings nobody clicks through. A model checker visits every reachable state of a small model and returns the exact steps that break a rule."
        : "No concurrency, retry, state machine, or money logic stood out. Types, a few tests, and e2e are enough here.",
    evidence: [
      ...formalFacts.flatMap((f) => f.evidence.map((e) => ({ ...e, note: e.note ?? f.claim }))).slice(0, 3),
      ...formalHot.slice(0, 4).map((h) => ({ path: h.path, line: h.signals[0]?.line, note: [...new Set(h.signals.map((s) => s.signal))].join(", ") })),
    ],
    targets: formalHot.slice(0, 5).map((h) => h.path),
    tools: formalTools(survey, lang),
    steps: [
      "Choose the strongest target, not the easiest: a promise the code makes, where a break harms users and tests rarely reach the breaking case. Start from the files above.",
      "State the property and the harm in one plain sentence each (for example: the Mac never stays awake after the session ends).",
      "Let the question pick the tool: event orderings suit TLA+; per-input code behavior suits a code-level verifier (Kani, CBMC, CrossHair); a claim that must hold at every size needs a proof (Verus for Rust, Lean).",
      "Keep the model true to the code: every action points at a file and function, and one atomic step in the code is one step in the model.",
      "Show each property failing on a broken variant (remove a check, reorder two steps) before trusting a pass; run TLA+ specs with `va formal <dir>` (supports seeded-bug `\\* expect: violation <Name>` configs and Java 11+ or Docker).",
      "Write a project-local skill that records the covered files, the bounds, the run command, and the sync commit; register the check with `va checks add --lane formal --bounds \"<bounds>\" --covers ...`.",
    ],
    doneWhen: [
      "One property is checked with one command, was seen failing on a planted break, and its scope (model, bounds, assumptions) is written down.",
      "The check records which files it covers and the commit it last matched, so `va drift` can flag it.",
    ],
  });

  // Scenario
  const visual = primary === "game" || primary === "web-ui" || primary === "mobile";
  const baselines = survey.verification.find((f) => f.claim === "screenshot baselines in tests");
  lanes.push({
    lane: "scenario",
    title: "Named scenarios captured on every run",
    verdict: baselines ? "present" : isGame ? "recommended" : visual ? "optional" : "skip",
    why: baselines
      ? `Screenshot baselines already exist (${baselines.evidence[0]?.path}). Check that they cover the screens users see most, use fixed seeds and data, and run in CI.`
      : isGame
      ? "Feel and visuals are hard to unit test. A fixed list of named scenarios captured headless every night, compared against reference frames, catches regressions a person would only notice by playing."
      : visual
        ? "For UI that must not drift visually, capture named screens and compare them against approved baselines."
        : page
          ? `The primary surface is ${primary}. ${pagePath} is a page users see too; capture its named screens only if it must not drift visually.`
          : "No visual surface.",
    evidence: baselines?.evidence ?? (!visual && page ? page.evidence.slice(0, 1) : []),
    targets: [],
    tools: [
      { name: "Playwright screenshots or toHaveScreenshot", why: "deterministic captures and pixel diffs against approved baselines", docs: "https://playwright.dev/docs/test-snapshots" },
      { name: "a scheduled CI job", why: "runs the captures nightly and uploads them as artifacts" },
      { name: "model judges from two different labs", why: "optional: score captures against reference frames for things pixel diffs miss, then fix the worst gaps first" },
    ],
    steps: [
      "Name the scenarios (10 to 40) that cover what users see.",
      "Add one command that captures each scenario headless, using the determinism lane's seeds so captures are stable.",
      "Run it in CI on a schedule and keep the captures as artifacts.",
      "For quality bars that are not pixel-exact (\"is the CPU good?\"), write a benchmark with a pass threshold, such as level 9 beating level 3 at least 90% of the time.",
    ],
    doneWhen: ["One command captures every named scenario, and CI runs it on a schedule."],
  });

  // Release
  const releaseCi = survey.ci.some((c) => c.runs.some((r) => /goreleaser|electron-builder|notarytool|codesign|attest|gh release|npm publish|cargo publish|tauri build/.test(r)) || /release/i.test(c.path));
  const privileged = formalHot.some((h) => h.signals.some((s) => s.signal === "system power and privileges"));
  const releaseDoc = survey.verification.find((f) => f.claim === "release validation doc");
  const releasePresent = Boolean(releaseDoc);
  lanes.push({
    lane: "release",
    title: "Release validation",
    verdict: releasePresent ? "present" : releaseCi || privileged ? "recommended" : "skip",
    why: releasePresent
      ? "A release validation doc exists. Keep it current with each release: what was run, what failed, and what was not tested."
      : privileged
        ? "The app changes system settings with elevated privileges on other people's machines. Prove releases on a throwaway machine and write down what you did not test."
        : releaseCi
          ? "The repo ships releases. Each one should carry a record of what was validated, plus checksums and provenance on the downloads."
          : "The repo does not appear to ship binaries.",
    evidence: [...(releaseDoc?.evidence ?? []), ...survey.ci.filter((c) => /release/i.test(c.path)).map((c) => ({ path: c.path }))],
    targets: ["docs/release-validation.md"],
    tools: [
      { name: "a throwaway VM", why: "run the full suite on a clean OS image you can delete" },
      { name: "a merge gate", why: "branch protection that requires the checks on every PR into main" },
      { name: "checksums and GitHub artifact attestations", why: "users can confirm a download came from your CI", docs: "https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations" },
    ],
    steps: [
      "Write docs/release-validation.md: what ran, on which machines, what failed, and what was not tested.",
      "Run the suite in a clean VM before each release.",
      "Do the real-world checks that no harness covers (for a laptop app: close the lid, drop the Wi-Fi, force-quit) and record the results.",
      "Publish checksums and attestations with each download.",
    ],
    doneWhen: ["Each release has a validation record that lists failures and untested areas."],
  });

  const order: Lane[] = ["rules", "e2e", "determinism", "unit", "property", "reference", "formal", "scenario", "release"];
  const sortedOrder = order.filter((l) => {
    const lane = lanes.find((x) => x.lane === l)!;
    return lane.verdict === "recommended";
  });

  const SURFACE_TEXT: Record<SurfaceKind, string> = {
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
  const written = lang ? ` written mostly in ${lang}` : "";
  const what = primary
    ? `${survey.name} looks like ${SURFACE_TEXT[primary]}${written}.`
    : lang
      ? `${survey.name} is${written}, but the survey could not tell what a user touches.`
      : `The survey could not tell what ${survey.name} is or what a user touches.`;
  const lanesText = sortedOrder.length ? `Recommended lanes, in order: ${sortedOrder.join(", ")}.` : "No lane needs adding.";
  const rulesFirst = sortedOrder.includes("rules");
  const skillFirst = sortedOrder.includes("e2e");
  const start =
    rulesFirst && skillFirst
      ? " Start with the repo rules and the verify skill. If you do only one thing, write down in the repo how to run the app and what proof to bring back."
      : rulesFirst
        ? " Start with the repo rules, so every agent knows which checks prove a change and what proof to bring back."
        : skillFirst
          ? " Start with the verify skill, so every agent can run the app the way a user does and bring back proof."
          : "";
  const summary = `${what} ${lanesText}${start}`;

  // The gate script needs no va, so it comes first, and the va line says how to get va.
  const gate = survey.verification.find((f) => f.claim === GATE_SCRIPT)?.evidence[0]?.path;
  const getVa = "It needs `va`: install it from your home folder with `(cd ~ && npm install --global verifyanything)`.";
  const rulesLines = [
    "## Verification",
    "",
    "Every PR carries proof that the change works. A PR without evidence is not ready to merge.",
    "",
    ...(gate
      ? [`- Run everything: \`./${gate}\`.`, `- Run only what a change touches: \`va affected --run\` runs every registered check whose covered files changed. The list lives in \`.verify/checks.json\`. ${getVa} Without \`va\`, run \`./${gate}\`.`]
      : [`- Run the checks: \`va affected --run\` runs every registered check whose covered files changed. The list lives in \`.verify/checks.json\`. ${getVa}`]),
  ];
  if (testCmd) rulesLines.push(`- Tests: \`${testCmd}\``);
  const evidence = primary === "mcp" ? "the tool calls and their responses" : "screenshots, video, or terminal transcripts";
  if (primary && primary !== "library") rulesLines.push(`- Drive the app: follow \`${skillDir}/SKILL.md\` and attach ${evidence} to the PR.`);
  if (isGame && nd.length) rulesLines.push("- The simulation stays deterministic: no unseeded random numbers and no wall clock in the core. Randomness comes from the seeded RNG and time from the tick counter.");
  rulesLines.push(
    "- A new check counts only after you have seen it fail on a broken version of the code (`va can-fail`). For a bug fix, the new test fails on the base branch.",
    "- End the PR body with what you did not verify.",
    "- Coverage percentage is a hint, never a gate.",
  );

  const unknowns = [...survey.unknowns];
  if (!devCmd && !launch && primary && !["library", "cli"].includes(primary)) unknowns.push("How to launch the app is unknown; the e2e lane is blocked until it is found.");

  return {
    repo: survey.root,
    name: survey.name,
    slug,
    head: survey.git.head,
    primarySurface: primary,
    summary,
    order: sortedOrder,
    lanes,
    proofBar: PROOF_BAR,
    rulesSection: rulesLines.join("\n"),
    unknowns,
  };
}

/**
 * Saves .verify/PLAN.md and .verify/plan.json, which the repo commits, and returns the PLAN.md path. plan.json leaves
 * out the absolute repo path, which differs on every machine and names the user's home folder. A committed link
 * cannot send these writes outside the repo: a link at PLAN.md or plan.json is replaced by a rename, and a link at
 * .verify, .verify/runs, or .verify/.gitignore stops the write.
 */
export function writePlan(repo: string, plan: VerificationPlan): string {
  const link = verifyLink(repo);
  if (link) throw new Error(`${link} is a symbolic link, so writing the plan could change files outside the repo. Replace it with a real folder or file, or plan without writing.`);
  const dir = ensureVerifyDir(repo);
  const { repo: _repo, ...saved } = plan;
  const planMd = join(dir, "PLAN.md");
  writeFileAtomic(repo, planMd, planToMarkdown(plan));
  writeFileAtomic(repo, join(dir, "plan.json"), JSON.stringify(saved, null, 2) + "\n");
  return planMd;
}

export function planToMarkdown(plan: VerificationPlan): string {
  const out: string[] = [];
  out.push(`# Verification plan for ${plan.name}`, "");
  if (plan.head) out.push(`Generated at commit \`${plan.head.slice(0, 12)}\`. This plan is a starting point from static signals; confirm each lane by reading the code it points at.`, "");
  out.push(plan.summary, "");
  out.push("| Lane | Verdict | Why |", "| --- | --- | --- |");
  for (const l of plan.lanes) out.push(`| ${l.lane} | ${l.verdict} | ${l.why.replace(/\|/g, "\\|")} |`);
  out.push("");
  for (const l of plan.lanes.filter((x) => x.verdict !== "skip")) {
    out.push(`## ${l.lane}: ${l.title} (${l.verdict})`, "", l.why, "");
    if (l.evidence.length) {
      out.push("Evidence:", "");
      for (const e of l.evidence) out.push(`- \`${e.path}${e.line ? `:${e.line}` : ""}\`${e.note ? ` (${e.note})` : ""}`);
      out.push("");
    }
    if (l.tools.length) {
      out.push("Tools:", "");
      for (const t of l.tools) out.push(`- **${t.name}**. ${t.why}${t.setup ? ` Setup: \`${t.setup}\`.` : ""}${t.docs ? ` ${t.docs}` : ""}`);
      out.push("");
    }
    out.push("Steps:", "");
    l.steps.forEach((s, i) => out.push(`${i + 1}. ${s}`));
    out.push("", "Done when:", "");
    for (const d of l.doneWhen) out.push(`- ${d}`);
    out.push("");
  }
  out.push("## The proof bar", "");
  for (const p of plan.proofBar) out.push(`- ${p}`);
  out.push("", "## Draft AGENTS.md section", "", "```markdown", plan.rulesSection, "```", "");
  if (plan.unknowns.length) {
    out.push("## Unknowns", "");
    for (const u of plan.unknowns) out.push(`- ${u}`);
    out.push("");
  }
  return out.join("\n");
}
