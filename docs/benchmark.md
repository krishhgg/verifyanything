# Benchmark

This page measures how often `va survey` and `va plan` get a repo right, and where they get it wrong. Every number here comes from a script in `bench/` that you can rerun.

## Accuracy

### Method

The corpus is 40 public repos, each pinned to a commit in [`bench/corpus.json`](../bench/corpus.json):

| Kind | Repos |
| --- | --- |
| Web apps | vercel/commerce (Next.js), drawdb-io/drawdb (Vite), maybe-finance/maybe (Rails), healthchecks/healthchecks (Django) |
| Games | gabrielecirulli/2048 and BKcore/HexGL (browser), hajimehoshi/go-inovation (Go), fishfolk/jumpy (Rust) |
| APIs | hagopj13/node-express-boilerplate (Express), nsidnev/fastapi-realworld-example-app (FastAPI), gothinkster/golang-gin-realworld-example-app (Go) |
| CLIs | sharkdp/fd (Rust), junegunn/fzf and charmbracelet/glow (Go), sindresorhus/np (Node), httpie/cli (Python) |
| Desktop | electron/fiddle (Electron), clash-verge-rev/clash-verge-rev (Tauri), rxhanson/Rectangle and exelban/stats (AppKit) |
| Mobile | bluesky-social/social-app (React Native), flutter/gallery (Flutter), Dimillian/IceCubesApp (iOS), android/nowinandroid (Android) |
| Browser extensions | darkreader/darkreader, refined-github/refined-github |
| Libraries | date-fns/date-fns (TypeScript), dateutil/dateutil and psf/requests (Python), serde-rs/json (Rust), shopspring/decimal (Go), google/gson (Java), RubyMoney/money (Ruby) |
| Monorepos | excalidraw/excalidraw, immich-app/immich, trpc/trpc |
| Concurrency-heavy | tokio-rs/mini-redis, hibiken/asynq, taskforcesh/bullmq, etcd-io/raft |

Each repo was labeled before the tool ran on it, by reading its README, manifests, directory tree, and main source files, without reading Verify Anything's source. The rubric is in [`bench/labeling.md`](../bench/labeling.md). A label records the primary surface, the lanes a careful engineer would set up, the lanes that would be wasted effort, and the files a formal model would start from. Lanes that are a judgment call are left unlabeled and do not count.

[`bench/accuracy.mjs`](../bench/accuracy.mjs) clones each repo at its pinned commit, runs the survey and plan, and scores them:

- **Surface**: the plan's primary surface equals the label. "Lenient" also accepts the label's listed alternatives.
- **Lanes**: a lane counts as flagged when its verdict is `recommended` or `present`. Precision is the share of flagged, labeled lanes that the label recommends. Recall is the share of recommended lanes that were flagged. Only e2e, determinism, property, reference, formal, scenario, and release are scored: every repo needs repo rules, and the unit verdict only says whether test files exist.
- **Formal hotspots**: precision is the share of reported formal hotspots (up to 8 per repo) that match a labeled glob.

```bash
npm run build
node bench/accuracy.mjs            # clones into ~/.cache/verifyanything-bench on first run
node bench/accuracy.mjs --only etcd-io/raft,hibiken/asynq
node --test bench/score.test.mjs   # checks the scorer itself
```

### Results

| Measure | Baseline (`86b0d19`) |
| --- | --- |
| Primary surface, exact | 25/40 (62.5%) |
| Primary surface, lenient | 26/40 (65.0%) |
| Lane precision | 81/88 (92.0%) |
| Lane recall | 81/117 (69.2%) |
| Formal hotspot precision | 29/102 (28.4%) |
| Labeled hotspot globs found | 29/101 (28.7%) |

Per lane at baseline:

| Lane | Flagged and needed | Flagged, not needed | Needed, not flagged |
| --- | --- | --- | --- |
| e2e | 27 | 0 | 2 |
| determinism | 1 | 0 | 9 |
| property | 20 | 2 | 2 |
| reference | 8 | 1 | 9 |
| formal | 11 | 3 | 4 |
| scenario | 1 | 0 | 8 |
| release | 13 | 1 | 2 |

Surface accuracy by kind at baseline: web 4/4, API 3/3, desktop 4/4, CLI 4/5, mobile 3/4, monorepo 2/3, extension 1/2, game 1/4, concurrency 1/4, library 2/7.

The full per-repo output, with every miss, is in [`bench/results/accuracy-baseline.json`](../bench/results/accuracy-baseline.json).

### Where it loses

- **Libraries outside npm, Python, and Rust have no library signal.** Go modules (shopspring/decimal, etcd-io/raft, hibiken/asynq), a Maven project (google/gson), and a Ruby gem (RubyMoney/money) get no surface, or the surface of a helper tool in `tools/`.
- **Tooling packages outvote the product.** serde-rs/json is called a CLI because `fuzz/Cargo.toml` declares fuzz targets as binaries. date-fns is called a CLI because two internal packages declare a `bin`. trpc is called a web app because its monorepo root and docs site depend on React.
- **Games without an engine dependency look like web pages.** 2048 and HexGL ship plain JavaScript (HexGL vendors three.js), so the survey sees only `index.html`. jumpy's engine is not in the list of Rust game crates, so it falls back to "Rust binary crate".
- **Some manifests are not read.** httpie declares its command in `setup.cfg`, and Now in Android applies the Android plugin through a version-catalog alias, so neither gets a surface.
- **A browser extension with a UI framework looks like a web app.** refined-github depends on Svelte for its own pages, and that outweighs `source/manifest.json`.
- **Determinism, scenario, and reference are under-recommended.** The plan recommends determinism and scenarios only for games, and reference vectors only when a file name says physics, money, date, or parse. The labels recommend determinism for tick-driven and clock-driven code (Raft, job queues, cron monitors), scenarios for apps that already keep screenshot baselines, and reference vectors for code that follows a spec (JSON, HTTP, the RealWorld API spec).
- **Formal hotspots are mostly noise.** About 7 in 10 reported hotspots are not where the ordering logic lives. The signal words (`retry`, `Promise.all`, `DispatchQueue`, `lock`) match UI components, test brokers, and Go doc comments as readily as they match queue and consensus code. In bluesky-social/social-app, taskforcesh/bullmq, excalidraw, and IceCubesApp, none of the reported hotspots is a labeled one.

### Limits of this benchmark

- One set of labels per repo. Another reader could label some lanes differently; lanes that felt like a judgment call were left out rather than guessed.
- The corpus is 40 repos, so one repo moves a percentage by 2.5 points.
- Hotspot labels name the files a reviewer would model first. A reported file outside that list can still hold some ordering logic, so hotspot precision is a lower bound on usefulness, not a count of wrong answers.
