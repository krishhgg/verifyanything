# How the corpus is labeled

Each repo in `corpus.json` carries labels written by reading the repo, before Verify Anything ran on it. The labels say what a careful engineer would set up for that repo. `accuracy.mjs` scores the survey and plan against them.

Read the README, the manifests, the directory tree, and the main source files. Do not run `va` or read Verify Anything's source while labeling, so the tool's rules cannot leak into the answer key.

## Fields

```json
{
  "repo": "owner/name",
  "sha": "full commit SHA",
  "category": "web | game | api | mcp | cli | desktop | mobile | extension | library | monorepo | concurrency",
  "surface": "web-ui | game | api | mcp | cli | desktop | mobile | extension | library",
  "alsoOk": [],
  "recommend": ["e2e", "property"],
  "notNeeded": ["determinism", "formal"],
  "hotspots": ["src/raft.go", "internal/rdb/*.go"],
  "reason": "one line on what the repo is and why these labels"
}
```

- `surface` is the thing a user touches first. A web app whose server only feeds its UI is `web-ui`. A JSON API with no UI is `api`. A server that agents connect to over the Model Context Protocol, whose tools an MCP client lists and calls, is `mcp`, even when it also ships a command to start it. A framework or package other code imports is `library`.
- `alsoOk` lists other surfaces a reasonable reader could pick. Leave it empty unless two answers are defensible.
- `recommend` and `notNeeded` cover only the judgment lanes: e2e, determinism, property, reference, formal, scenario, release. Leave a lane out of both lists when it is a judgment call. The rules and unit lanes are not labeled: every repo needs repo rules, and the unit verdict only depends on whether test files exist.
- `hotspots` are globs for the files a reviewer would model first if they wrote a formal model: where locks, retries, queues, leases, consensus, crash recovery, multi-step money movement, or privileged system changes live. Up to 8 globs. Use `[]` when the repo has no such code.

## When a lane is recommended

A lane goes in `recommend` when a careful engineer would spend time on it for this repo, or it already exists and should be kept. It goes in `notNeeded` when time spent on it would be wasted.

| Lane | Recommend when | Not needed when |
| --- | --- | --- |
| e2e | A person or an agent runs it: web UI, game, API, MCP server, CLI, desktop, mobile, extension | Never for an app. Leave unlabeled for a pure library |
| determinism | A core loop must replay exactly: games, simulations, tick-driven state machines such as consensus, schedulers whose tests need a fake clock | CRUD apps, UI shells, libraries with no randomness or clock in their logic |
| property | Pure logic with a rule you can state over many inputs: parsers, serializers, math, money, dates, matching or sorting algorithms | Glue code, UI shells, CRUD with no transformation logic |
| reference | The right answer lives outside the code: a spec or RFC (JSON, HTTP, dates, time zones), currency tables, financial rules, physics constants, a game's published rules | The app defines its own behavior and nothing outside it says what is right |
| formal | A bug would live in an ordering: locks, retries, queues, leases, consensus, crash recovery, money moving across steps, privileged system changes | CRUD, UI, stateless libraries, single-threaded CLIs |
| scenario | Games and apps where the look is the product, such as a canvas drawing app | APIs, MCP servers, CLIs, libraries |
| release | The project ships binaries or installers to other people's machines (desktop, mobile, binary CLIs), or changes system settings | Example and template apps, and services only their owner deploys |

## Scoring

- Surface accuracy: the primary surface equals `surface` (strict), or is in `surface` plus `alsoOk` (lenient).
- A lane counts as flagged when the plan's verdict is `recommended` or `present`.
- Lane precision: flagged lanes that are in `recommend`, over flagged lanes that are in `recommend` or `notNeeded`. Unlabeled lanes do not count.
- Lane recall: lanes in `recommend` that were flagged, over all lanes in `recommend`.
- Hotspot precision: reported formal hotspots that match a `hotspots` glob, over all reported formal hotspots. A repo with `hotspots: []` that gets any hotspot scores 0 for that repo.
- Hotspot recall: `hotspots` globs matched by at least one reported hotspot, over all globs.
