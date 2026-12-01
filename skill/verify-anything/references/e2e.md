# Build a verify skill that drives the real app

A verify skill is a project-local skill that any agent can follow to launch the app, check that it is worth driving, use a feature the way a user does, and keep evidence. It is the difference between "tests pass" and "here is the app doing it". The method follows Lauren Tan's pstack `/create-verification-skill` and TesterArmy's e2e generator of the same name.

## 1. Interview the repo, not the person

Answer these from the code. Ask the person only what you cannot observe.

| Question | Where to look | What it decides |
| --- | --- | --- |
| Surface | `survey_repo` surfaces, README, routes, `bin`, menus | One skill per primary surface. Name the others for a later run. |
| Run | dev and start scripts, Makefile, README quick start, Dockerfile, Procfile | The Launch command. Prefer a production build when a dev server compiles routes on first visit, since that reads as broken to an agent. Launch must reach a usable state from an empty data directory, including migrations and seed data. |
| Drive | existing Playwright, Cypress, or e2e specs; PTY helpers; debug ports; curl-able endpoints | Existing harnesses first: their selectors, seeds, and sign-in steps are the best source. Then a generic recipe from the table below. |
| Observe | screenshots, video, traces, terminal output, response bodies, logs, DB rows, files written | What the Evidence section captures and where. |
| Isolate | ports, data dirs, profiles, simulators | Whether two instances can run side by side. If not, the skill says so and refuses to drive an instance it did not start. |
| Name | package or repo name | `verify-<app>`, lowercase, no scope. |

If a `verify-<app>` skill already exists, read it before writing. Keep its files, add what the map lacks, and change a file only where the app contradicts it.

## 2. Drive recipes by surface

| Surface | Drive with | Evidence |
| --- | --- | --- |
| Web app | The repo's Playwright or Cypress setup if present. Otherwise Playwright (`npm init playwright@latest`) for scripted drives, or TesterArmy e2e (`npx e2e init`) for plain-English `agent.act` steps with exact `expect` assertions and an MCP server for live driving. | Screenshot after each meaningful step, a video of the journey (`video: 'on'`), the trace, and the side effect (row, request, file). |
| Browser game or canvas app | A test harness route such as `/?harness` that exposes pause, step one frame, place an entity at exact coordinates, set a seed or CPU level, and read a state hash. Drive it with Playwright `page.evaluate`. Add test-only stages or levels that never ship, such as a hazard testbed with one of each hazard. | Screenshots at named frames, a short video, and the state hash at each step. |
| HTTP API or service | Start it with the documented command, wait for the health route, then call real endpoints with `curl` or `fetch`. TesterArmy e2e's `web()` target can start and stop it for you. | Request, response status and body, and the side effect in the database or queue, read back through a second path. |
| MCP server | Build once, then start the server with its launch command and connect an MCP client, the way an agent does. From the shell: `npx @modelcontextprotocol/inspector --cli <launch command> --method tools/list`, then `--method tools/call --tool-name <tool> --tool-arg key=value` for each tool. In a script: the TypeScript SDK's `Client` with `StdioClientTransport`, or the Python SDK's `ClientSession` with `stdio_client`. For a server over HTTP, connect to its URL instead (`--transport http`). Call each tool with real arguments, and once with a bad one. | The tool list, each request and response as JSON, the error a bad argument returns, and the side effect a tool claims (a file written, a row, an outside API call), read back another way. |
| CLI or TUI | Build once, then each drive in its own PTY or tmux session (`tmux new-session -d -s va-<id>`, `tmux send-keys`, `tmux capture-pane -p`). Record with asciinema when a replay helps. | The command, stdout, stderr, exit code, and files written, saved as a transcript. |
| Electron | Playwright's `_electron.launch`. | Same as web, plus the main-process log. |
| Tauri | `tauri-driver` (WebDriver). | Same as web. |
| Native macOS | Build the `.app`, launch it with `open -n`, drive it with XCUITest or AppleScript and the accessibility API (`osascript`, System Events), capture with `screencapture -x` and `screencapture -v` for video. For apps that change system settings (power, network, privileges), prove it in a throwaway VM (Tart or UTM), never only on your own machine. TesterArmy e2e has no native desktop engine yet. | Screenshots, a screen recording, and the system state the app changed (`pmset -g`, `networksetup`, `launchctl print`), read before and after. |
| iOS or Android | TesterArmy e2e's mobile engine, or Maestro flows, on a simulator or emulator. | Screenshots and video from the device, plus backend side effects. |
| Library | A scratch consumer project that installs the built package and calls the public API the way a user would. The `examples/` directory is a good start. | The consumer's output and exit code. |

Prefer stable handles: ARIA roles and accessible names, labels, `data-testid`, route paths, prompt strings. Avoid coordinates and tab order unless the surface is a canvas, where the harness provides exact positions.

## 3. Write the skill

Write `.agents/skills/verify-<app>/SKILL.md`. If the repo has `.claude/skills/`, add a relative symlink `.claude/skills/verify-<app>` pointing at `../../.agents/skills/verify-<app>` so Claude Code finds it too. Use [verify-skill-template.md](verify-skill-template.md) as the shape. Every section says what the interview found; no placeholders survive.

- **Frontmatter.** `name: verify-<app>` and a `description` that names the app, the surface, and when to use it. Without frontmatter the skill never registers.
- **Launch.** The exact command, the ports and env it needs, what seeds the data, and the line or request that shows it is ready. Ready means usable, not just that a process answers: a database health check can pass while its init scripts still run. Include teardown. For a short-lived CLI, launch means build once, then a fresh isolated session per drive.
- **Doctor.** One read-only check that answers "is this instance worth driving?": process up, right build, port owned by this run, auth valid. Run it first, and again after anything surprising.
- **Drive.** The harness recipe with real selectors and commands from this repo.
- **Evidence.** What a proof keeps and where it goes, and the proof standards: the real user path, the action and the resulting state, side effects checked in their store, mocks only where a production boundary already isolates the external system.
- **Cleanup.** Stop what this run started, never by process name. Remove scratch state. Never remove evidence, and name where it lives.
- **Helpers.** Any script the skill ships is executable, and the skill body shows how to call it. When agents keep writing throwaway scripts to click through the app, build a small control CLI instead: a few composable commands, `--json` output, `--dry-run` on anything destructive, and errors that say what to do.

## 4. Seed the feature map

Create `features/README.md` and one file per user-facing feature, starting with the top three to five from routes, navigation, commands, or docs. Follow [feature-map-example/](feature-map-example/). Each feature file has exactly these H2 sections, written from the user's point of view:

1. `Sub-features`: short ids, one line each.
2. `How to get to it (user POV)`: every entry point a user has.
3. `Driving it with <harness>`: starts with `Preconditions:`, then labeled bullets pairing each user action with the exact command and the observable result.
4. `Gotchas`: what wastes or invalidates a run, and what reads as broken but is not.

If the seed data lacks a precondition a journey needs, the journey reports a failure and the reason goes in `Gotchas`. Never weaken a journey to make it pass. A proof that drives one convenient entry point is incomplete when the map lists others.

## 5. Prove the skill once

Follow it end to end as the next agent would: Launch, Doctor, drive one mapped feature, capture evidence with `record_artifact`, Cleanup, then confirm the evidence still exists at its named location. A cleanup that eats the proof fails this step. Run Cleanup after every failed attempt too, so broken runs do not strand ports and processes. A skill that was never executed is a draft.

If you proved it in a stand-in (a container instead of a fresh VM, a local stack instead of staging), list every setup step the stand-in did that the real target will not. Those stay unverified until a run on the real target.

Register any scripted drive (a smoke spec, a replay, a harness script) with `register_check --lane e2e`, then `check_can_fail` it with a break a user would notice, such as a renamed button or a handler that no longer saves. Measure it for flakiness first (next section), then pass `times: 3` or more to `check_can_fail`. Every unbroken run must pass and every broken run must fail; a check that comes back `flaky` is not proven. Set `expect` to the failure a user would see (the assertion on the missing button or the unsaved row), so a break that crashes the app at startup comes back `wrong-reason` instead of passing as proof.

## Flaky checks

A flaky check passes and fails on the same code. Its result is not evidence either way: a pass can be luck, and a failure can be noise. At Google, about 84% of the pass-to-fail transitions in CI involved a flaky test, so people learn to ignore red, and real bugs go with it.

- **A pass that needed a retry is not a pass.** Collect evidence with retries off (`--retries 0` in Playwright and TesterArmy e2e). Where CI retries, add `--fail-on-flaky-tests` (Playwright 1.52 and later) so a pass on retry fails the run, or report every test the runner marks flaky.
- **Measure before you register.** In Luo et al.'s study of flaky tests, 78% were flaky from the day they were written. Run a new check ten times before `register_check`: `npx playwright test tests/checkout.spec.ts --repeat-each 10 --retries 0`, or `npx e2e run <file> --repeat-each 10 --retries 0`. Ten passes out of ten is the bar. Nine is a flaky check.
- **Find the cause; do not add a sleep.** The most common causes are a fixed delay where the test should wait for a condition, concurrency, and dependence on test order. Wait for the element or value you are about to use (`await expect(locator).toBeVisible()`, `await expect.poll(() => read()).toBe(want)`), give each test its own data, and make each test pass when run alone.
- **An agent judgment is not a check.** A step that asks a model whether the screen looks right can answer differently next run. Pair it with an exact assertion, and register only runs that call no model, or that replay recorded steps with e2e's `--strict-cache`.
- **Never quarantine, skip, or retry a check into green.** Google warns that quarantining "could easily mask a real race condition or some other bug in the code." Report a flaky check as a finding with its pass rate (`record_note`), and do not count it as evidence.
- **Re-prove a test a healer agent changed.** Playwright's healer replays a failing test, patches locators, waits, or data, and "Re-runs the test until it passes or until guardrails stop the loop." A healed test can pass for the wrong reason, so run `check_can_fail` on it again with the break it is meant to catch. The healer can also mark a test skipped "if the healer believes that functionality is broken." A skipped test is a claim that the app is broken: reproduce it and report it, and do not count it as passing.

## Converting video to a GIF for a PR

```bash
ffmpeg -y -i run.webm -vf "fps=12,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse" run.gif
```

Then `record_artifact` the GIF. GitHub renders GIFs inline in PR bodies; it links videos.
