import type { SurfaceKind } from "./types.js";

export const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".rs": "Rust",
  ".go": "Go",
  ".swift": "Swift",
  ".kt": "Kotlin",
  ".kts": "Kotlin",
  ".java": "Java",
  ".scala": "Scala",
  ".rb": "Ruby",
  ".php": "PHP",
  ".cs": "C#",
  ".fs": "F#",
  ".c": "C",
  ".h": "C",
  ".cc": "C++",
  ".cpp": "C++",
  ".hpp": "C++",
  ".m": "Objective-C",
  ".mm": "Objective-C",
  ".dart": "Dart",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".erl": "Erlang",
  ".hs": "Haskell",
  ".ml": "OCaml",
  ".clj": "Clojure",
  ".zig": "Zig",
  ".lua": "Lua",
  ".vue": "Vue",
  ".svelte": "Svelte",
  ".astro": "Astro",
  ".sol": "Solidity",
  ".tla": "TLA+",
  ".lean": "Lean",
  ".dfy": "Dafny",
  ".qnt": "Quint",
  ".als": "Alloy",
};

export const CODE_EXTS = new Set(
  Object.keys(LANGUAGE_BY_EXT).filter((e) => ![".tla", ".lean", ".dfy", ".qnt", ".als"].includes(e)),
);

export interface DepSignature {
  /** Dependency name, or a prefix ending in `*`. */
  dep: string;
  label: string;
  surface?: SurfaceKind;
}

/** npm dependencies that reveal what the project is. */
export const NPM_FRAMEWORKS: DepSignature[] = [
  { dep: "next", label: "Next.js", surface: "web-ui" },
  { dep: "nuxt", label: "Nuxt", surface: "web-ui" },
  { dep: "@remix-run/*", label: "Remix", surface: "web-ui" },
  { dep: "@sveltejs/kit", label: "SvelteKit", surface: "web-ui" },
  { dep: "svelte", label: "Svelte", surface: "web-ui" },
  { dep: "astro", label: "Astro", surface: "web-ui" },
  { dep: "@angular/core", label: "Angular", surface: "web-ui" },
  { dep: "vue", label: "Vue", surface: "web-ui" },
  { dep: "react-dom", label: "React DOM", surface: "web-ui" },
  { dep: "solid-js", label: "Solid", surface: "web-ui" },
  { dep: "preact", label: "Preact", surface: "web-ui" },
  { dep: "@builder.io/qwik", label: "Qwik", surface: "web-ui" },
  { dep: "lit", label: "Lit", surface: "web-ui" },
  { dep: "gatsby", label: "Gatsby", surface: "web-ui" },
  { dep: "vite", label: "Vite" },
  { dep: "pixi.js", label: "PixiJS", surface: "game" },
  { dep: "phaser", label: "Phaser", surface: "game" },
  { dep: "three", label: "three.js", surface: "game" },
  { dep: "@babylonjs/core", label: "Babylon.js", surface: "game" },
  { dep: "kaboom", label: "Kaboom", surface: "game" },
  { dep: "kaplay", label: "KAPLAY", surface: "game" },
  { dep: "excalibur", label: "Excalibur", surface: "game" },
  { dep: "matter-js", label: "Matter.js", surface: "game" },
  { dep: "electron", label: "Electron", surface: "desktop" },
  { dep: "@tauri-apps/api", label: "Tauri", surface: "desktop" },
  { dep: "@tauri-apps/cli", label: "Tauri", surface: "desktop" },
  { dep: "@neutralinojs/lib", label: "Neutralino", surface: "desktop" },
  { dep: "expo", label: "Expo", surface: "mobile" },
  { dep: "react-native", label: "React Native", surface: "mobile" },
  { dep: "@capacitor/core", label: "Capacitor", surface: "mobile" },
  { dep: "express", label: "Express", surface: "api" },
  { dep: "fastify", label: "Fastify", surface: "api" },
  { dep: "hono", label: "Hono", surface: "api" },
  { dep: "koa", label: "Koa", surface: "api" },
  { dep: "@nestjs/core", label: "NestJS", surface: "api" },
  { dep: "elysia", label: "Elysia", surface: "api" },
  { dep: "@trpc/server", label: "tRPC", surface: "api" },
  { dep: "@hapi/hapi", label: "hapi", surface: "api" },
  { dep: "commander", label: "Commander", surface: "cli" },
  { dep: "yargs", label: "yargs", surface: "cli" },
  { dep: "@oclif/core", label: "oclif", surface: "cli" },
  { dep: "cac", label: "cac", surface: "cli" },
  { dep: "citty", label: "citty", surface: "cli" },
  { dep: "clipanion", label: "Clipanion", surface: "cli" },
  { dep: "ink", label: "Ink (TUI)", surface: "cli" },
  { dep: "@modelcontextprotocol/sdk", label: "MCP SDK", surface: "mcp" },
  // Version 2 of the TypeScript SDK ships the server half as its own package.
  { dep: "@modelcontextprotocol/server", label: "MCP SDK", surface: "mcp" },
  { dep: "fastmcp", label: "FastMCP", surface: "mcp" },
  { dep: "mcp-framework", label: "mcp-framework", surface: "mcp" },
  { dep: "xstate", label: "XState" },
  { dep: "prisma", label: "Prisma" },
  { dep: "@prisma/client", label: "Prisma" },
  { dep: "drizzle-orm", label: "Drizzle" },
  { dep: "typeorm", label: "TypeORM" },
  { dep: "mongoose", label: "Mongoose" },
  { dep: "stripe", label: "Stripe" },
];

export const NPM_TEST_TOOLS: DepSignature[] = [
  { dep: "vitest", label: "Vitest" },
  { dep: "jest", label: "Jest" },
  { dep: "mocha", label: "Mocha" },
  { dep: "ava", label: "AVA" },
  { dep: "uvu", label: "uvu" },
  { dep: "@playwright/test", label: "Playwright Test" },
  { dep: "playwright", label: "Playwright" },
  { dep: "playwright-core", label: "Playwright (playwright-core)" },
  { dep: "cypress", label: "Cypress" },
  { dep: "e2e", label: "e2e (TesterArmy)" },
  { dep: "@e2e-dev/*", label: "e2e (TesterArmy)" },
  { dep: "puppeteer", label: "Puppeteer" },
  { dep: "webdriverio", label: "WebdriverIO" },
  { dep: "@testing-library/*", label: "Testing Library" },
  { dep: "fast-check", label: "fast-check (property-based)" },
  { dep: "@fast-check/*", label: "fast-check (property-based)" },
  { dep: "detox", label: "Detox" },
  { dep: "@stryker-mutator/core", label: "Stryker (mutation testing)" },
];

/** Python manifests: pyproject.toml, requirements*.txt, setup.py, setup.cfg, and Pipfile. */
export const PY_MANIFEST = /(^|\/)(pyproject\.toml|requirements[^/]*\.txt|setup\.py|setup\.cfg|Pipfile)$/;

/**
 * A Python package named as a dependency entry: `name`, `name>=1`, `"name[extra]"`, `name = "^1"`, `name (>=1)`, or
 * `name @ https://...`. A word in a description, such as "hypothesis tests" or "a hypothesis (A/B)", is not one.
 * Package names are case-insensitive.
 */
function pyDep(names: string): RegExp {
  return new RegExp(
    `(^|["'\\s,[])(${names})(\\[[\\w,\\s-]*\\])?\\s*(==|>=|<=|~=|!=|<|>|=|;|\\(\\s*(==|>=|<=|~=|!=|<|>)|@\\s*[a-z][a-z0-9+.-]*:|["',\\]]|$)`,
    "im",
  );
}

/** Text signatures for non-npm manifests: [manifest file pattern, regex, label, surface?]. */
export const MANIFEST_SIGNATURES: { file: RegExp; pattern: RegExp; label: string; surface?: SurfaceKind; test?: boolean }[] = [
  { file: PY_MANIFEST, pattern: pyDep("fastapi"), label: "FastAPI", surface: "api" },
  { file: PY_MANIFEST, pattern: pyDep("flask"), label: "Flask", surface: "api" },
  { file: PY_MANIFEST, pattern: pyDep("django"), label: "Django", surface: "web-ui" },
  { file: PY_MANIFEST, pattern: pyDep("starlette"), label: "Starlette", surface: "api" },
  { file: PY_MANIFEST, pattern: pyDep("aiohttp"), label: "aiohttp", surface: "api" },
  { file: PY_MANIFEST, pattern: pyDep("typer|click"), label: "Typer/Click", surface: "cli" },
  { file: PY_MANIFEST, pattern: pyDep("textual|rich"), label: "Textual/Rich (TUI)", surface: "cli" },
  { file: PY_MANIFEST, pattern: pyDep("pygame|arcade|pyglet"), label: "Python game library", surface: "game" },
  { file: PY_MANIFEST, pattern: pyDep("streamlit|gradio"), label: "Streamlit/Gradio", surface: "web-ui" },
  // The `mcp` or `fastmcp` package as a dependency entry, not a project named mcp-something.
  { file: PY_MANIFEST, pattern: /(^|["'\s,[])(mcp|fastmcp)(\[[\w,\s-]*\])?\s*(==|>=|<=|~=|!=|<|>|=|;|["',\]]|$)/m, label: "MCP Python SDK", surface: "mcp" },
  { file: PY_MANIFEST, pattern: /\bpytest\b/i, label: "pytest", test: true },
  { file: PY_MANIFEST, pattern: pyDep("hypothesis"), label: "Hypothesis (property-based)", test: true },
  { file: PY_MANIFEST, pattern: pyDep("playwright"), label: "Playwright (Python)", test: true },
  { file: PY_MANIFEST, pattern: pyDep("crosshair-tool"), label: "CrossHair (symbolic checks)", test: true },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*axum\s*=/m, label: "axum", surface: "api" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*actix-web\s*=/m, label: "Actix Web", surface: "api" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*rocket\s*=/m, label: "Rocket", surface: "api" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*warp\s*=/m, label: "warp", surface: "api" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*clap\s*=/m, label: "clap", surface: "cli" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*ratatui\s*=/m, label: "ratatui (TUI)", surface: "cli" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*(bevy|bones_framework|macroquad|ggez|fyrox|notan|comfy|tetra|piston_window)\s*=/m, label: "Rust game engine", surface: "game" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*tauri\s*=/m, label: "Tauri", surface: "desktop" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*(egui|eframe|iced|gtk4?|slint)\s*=/m, label: "Rust GUI toolkit", surface: "desktop" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*(leptos|yew|dioxus)\s*=/m, label: "Rust web UI", surface: "web-ui" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*(rmcp|rust-mcp-sdk)\s*=/m, label: "Rust MCP SDK", surface: "mcp" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*tokio\s*=/m, label: "Tokio" },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*proptest\s*=/m, label: "proptest (property-based)", test: true },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*quickcheck\s*=/m, label: "quickcheck (property-based)", test: true },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*loom\s*=/m, label: "loom (concurrency permutation testing)", test: true },
  { file: /(^|\/)Cargo\.toml$/, pattern: /^\s*(insta)\s*=/m, label: "insta (snapshots)", test: true },
  { file: /(^|\/)go\.mod$/, pattern: /github\.com\/(gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi)/, label: "Go web framework", surface: "api" },
  { file: /(^|\/)go\.mod$/, pattern: /github\.com\/(spf13\/cobra|urfave\/cli)/, label: "Go CLI framework", surface: "cli" },
  { file: /(^|\/)go\.mod$/, pattern: /github\.com\/charmbracelet\/bubbletea/, label: "Bubble Tea (TUI)", surface: "cli" },
  { file: /(^|\/)go\.mod$/, pattern: /github\.com\/(mark3labs\/mcp-go|modelcontextprotocol\/go-sdk|metoro-io\/mcp-golang)\b/, label: "Go MCP SDK", surface: "mcp" },
  { file: /(^|\/)go\.mod$/, pattern: /pgregory\.net\/rapid/, label: "rapid (property-based)", test: true },
  { file: /(^|\/)go\.mod$/, pattern: /github\.com\/leanovate\/gopter/, label: "gopter (property-based)", test: true },
  { file: /(^|\/)go\.mod$/, pattern: /github\.com\/hajimehoshi\/ebiten/, label: "Ebitengine", surface: "game" },
  { file: /(^|\/)Gemfile$/, pattern: /['"]rails['"]/, label: "Rails", surface: "web-ui" },
  { file: /(^|\/)Gemfile$/, pattern: /['"]sinatra['"]/, label: "Sinatra", surface: "api" },
  { file: /(^|\/)Gemfile$/, pattern: /['"]rspec/, label: "RSpec", test: true },
  { file: /(^|\/)Gemfile$/, pattern: /['"]capybara['"]/, label: "Capybara", test: true },
  { file: /(^|\/)pubspec\.yaml$/, pattern: /^\s*flutter:/m, label: "Flutter", surface: "mobile" },
  { file: /(^|\/)Package\.swift$/, pattern: /swift-testing|\.testTarget/, label: "Swift test target", test: true },
  { file: /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/, pattern: /spring-boot/, label: "Spring Boot", surface: "api" },
  { file: /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/, pattern: /com\.android\.application|\bandroid\.application\b/, label: "Android app", surface: "mobile" },
  { file: /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/, pattern: /jqwik/, label: "jqwik (property-based)", test: true },
  { file: /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/, pattern: /junit/i, label: "JUnit", test: true },
  { file: /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/, pattern: /kotest-property/, label: "Kotest property (property-based)", test: true },
  { file: /(^|\/)mix\.exs$/, pattern: /:phoenix\b/, label: "Phoenix", surface: "web-ui" },
  { file: /(^|\/)mix\.exs$/, pattern: /:stream_data\b/, label: "StreamData (property-based)", test: true },
  { file: /\.csproj$/, pattern: /Microsoft\.AspNetCore|Sdk="Microsoft\.NET\.Sdk\.Web"/, label: "ASP.NET Core", surface: "api" },
  { file: /\.csproj$/, pattern: /\bModelContextProtocol\b/, label: ".NET MCP SDK", surface: "mcp" },
  { file: /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/, pattern: /io\.modelcontextprotocol/, label: "Java MCP SDK", surface: "mcp" },
  { file: /\.csproj$/, pattern: /FsCheck/, label: "FsCheck (property-based)", test: true },
  { file: /\.csproj$/, pattern: /Maui/, label: ".NET MAUI", surface: "mobile" },
];

/** Signals that a file holds logic where ordering, retries, money, or privileges matter. */
export const FORMAL_SIGNALS: { signal: string; pattern: RegExp; weight: number; exts?: string[] }[] = [
  { signal: "locks and shared state", pattern: /\b(Mutex|RwLock|Semaphore|ReentrantLock|NSLock|os_unfair_lock|threading\.Lock|asyncio\.Lock|sync\.Mutex|flock)\b|\bsynchronized\b(?!\s*[=:?,)])/, weight: 4 },
  { signal: "atomics", pattern: /\b(Atomic(Bool|Boolean|Int|Integer|Long|LongArray|Reference|Ptr|Cell|Value|U8|U16|U32|U64|Usize|I8|I16|I32|I64|Isize|Uint32|Uint64|Int32|Int64)|atomic\.\w+|std::atomic|compareAndSwap|compare_exchange)\b/, weight: 4 },
  { signal: "concurrent tasks", pattern: /\b(Promise\.(all|race|any|allSettled)|asyncio\.(gather|create_task)|tokio::spawn|thread::spawn|go func|DispatchQueue(?!\.main\b)|Task\.detached|withTaskGroup|ThreadPoolExecutor|Worker\()\b/, weight: 3 },
  { signal: "channels and queues", pattern: /\b(chan\s+\w|mpsc::|crossbeam|BlockingQueue|asyncio\.Queue|job queue|enqueue|dequeue|bullmq|sqs)\b/i, weight: 3 },
  { signal: "retries and timeouts", pattern: /\b(retry|retries|backoff|exponential|lease|heartbeat|circuit.?breaker)\b|\bdeadline\b(?!\s*:)/i, weight: 3 },
  { signal: "state machine", pattern: /\b(state.?machine|statechart|createMachine|useMachine|FSM|transitionTo)\b|\btransitions\s*[:=]/i, weight: 3 },
  { signal: "exactly-once and idempotency", pattern: /\b(idempoten\w*|exactly.once|at.least.once|deduplication.?id|outbox|saga|two.phase|quorum|optimistic.lock|version.conflict)\b/i, weight: 4 },
  { signal: "money", pattern: /\b(ledger|refund|payout|invoice|subtotal|currency|amount_?cents|chargeback|settlement|account_?balance)\b/i, weight: 3 },
  { signal: "system power and privileges", pattern: /\b(sudo|pmset|launchctl|launchd|setuid|systemctl|IOPMAssertion|caffeinate|SMAppService|polkit)\b/, weight: 4 },
  { signal: "crash recovery", pattern: /\b(fsync|fdatasync|write.?ahead|crash.?recovery|journaling|compensating)\b|\brollback\s*\(|\bROLLBACK\b/i, weight: 2 },
  { signal: "database locks and transactions", pattern: /\b(select_for_update|skip_locked|for update|skip locked|pg_(try_)?advisory_\w+|advisory_?lock\w*|with_lock|transaction\.atomic|isolation_?level)\b|\.lock!/i, weight: 4 },
  { signal: "distributed locks", pattern: /\b(lock_?(key|token|duration|ttl|timeout)s?|(acquire|release|extend|renew)_?locks?|stalled_?jobs?|visibility_?timeout)\b/i, weight: 4 },
  { signal: "unsafe memory", pattern: /\bunsafe\s*\{|(?<![.\w])(memcpy|malloc|realloc|free)\s*\(|\b(reinterpret_cast|UnsafeMutablePointer|UnsafeMutableRawPointer)\b/, weight: 3, exts: [".c", ".h", ".cc", ".cpp", ".hpp", ".rs", ".swift", ".m", ".mm", ".zig"] },
];

export const NONDETERMINISM_SIGNALS: { signal: string; pattern: RegExp; weight: number; gameOnly?: boolean }[] = [
  { signal: "unseeded random", pattern: /\bMath\.random\(|\brandom\.(random|randint|choice|shuffle|uniform)\(|\bthread_rng\(|\brand::random|\bmath\/rand\b|\barc4random|\bRandom\(\)|\bcrypto\.randomUUID\(|\buuid(v4|\.v4|4)\(/, weight: 3 },
  { signal: "wall clock", pattern: /\bDate\.now\(|\bnew Date\(\)|\bperformance\.now\(|\btime\.time\(|\bdatetime\.now\(|\bSystemTime::now|\bInstant::now|\btime\.Now\(|\bDate\(\)|\bCFAbsoluteTimeGetCurrent/, weight: 2 },
  { signal: "frame timing", pattern: /\brequestAnimationFrame\(|\bdeltaTime\b|\bdelta(MS|Ms)?\b|\bticker\.add\(/, weight: 2, gameOnly: true },
  { signal: "engine-dependent math", pattern: /\bMath\.(sin|cos|tan|atan2|exp|log|pow|sqrt)\(/, weight: 1, gameOnly: true },
  { signal: "unordered iteration", pattern: /\bHashMap<|\bHashSet<|\bfor\s+\w+\s*,\s*\w+\s*:=\s*range\s+\w+\s*\{/, weight: 1 },
];

/** Filename tokens that suggest pure logic worth property testing. Each must start a word of the name. */
export const PURE_NAME_TOKENS = [
  "parse",
  "parser",
  "lexer",
  "tokeniz",
  "format",
  "serializ",
  "encode",
  "decode",
  "codec",
  "date",
  "time",
  "calendar",
  "math",
  "calc",
  "compute",
  "validat",
  "schema",
  "money",
  "currency",
  "price",
  "convert",
  "diff",
  "merge",
  "sort",
  "physics",
  "geometry",
  "vector",
  "collision",
  "hash",
  "checksum",
  "slug",
  "url",
  "path",
  "semver",
  "version",
  "rng",
  "random",
  "knockback",
  "damage",
  "total",
  "subtotal",
  "tax",
  "discount",
  "coupon",
  "pricing",
  "billing",
  "cart",
  "interest",
  "round",
];

export const SURFACE_PRIORITY: SurfaceKind[] = ["game", "desktop", "mobile", "web-ui", "extension", "mcp", "api", "cli", "library"];

/**
 * An import statement that brings in an MCP server module, not only a client: TypeScript or JavaScript, Python, Go,
 * Rust, .NET, and Java. It must start a line, so a tool that names these packages in its own strings does not count.
 */
export const MCP_SERVER_IMPORT = new RegExp(
  [
    `^\\s*(?:import\\b[^\\n]*?|\\}\\s*)from\\s*["']@modelcontextprotocol/(?:sdk/)?server\\b`,
    `^\\s*(?:const|let|var)\\s[^\\n]*require\\(\\s*["']@modelcontextprotocol/(?:sdk/)?server\\b`,
    `^\\s*from\\s+(?:mcp\\.server[\\w.]*|fastmcp[\\w.]*)\\s+import\\b`,
    `^\\s*from\\s+mcp\\s+import\\b[^\\n]*\\b(?:FastMCP|Server)\\b`,
    `^\\s*import\\s+fastmcp\\b`,
    `^\\s*(?:import\\s+)?(?:\\w+\\s+)?"github\\.com/(?:mark3labs/mcp-go/server|modelcontextprotocol/go-sdk/mcp)"`,
    `^\\s*use\\s+rmcp\\b`,
    `^\\s*using\\s+ModelContextProtocol\\.Server\\b`,
    `^\\s*import\\s+io\\.modelcontextprotocol\\.server\\b`,
  ].join("|"),
  "m",
);
/** A line of code that creates or starts an MCP server. */
export const MCP_SERVER_START =
  /\b(McpServer|StdioServerTransport|StreamableHTTPServerTransport|SSEServerTransport|FastMCP|NewMCPServer|ServeStdio|ServeStreamableHTTP|StdioTransport|ServerHandler|stdio_server|McpServerFeatures|AddMcpServer)\b|\bmcp\.NewServer\s*\(|\bnew\s+Server\s*\(\s*\{\s*name\b/;
