# Drive the real app

An end-to-end check starts the app the way a user does and uses it the way a user does. It catches what unit tests cannot: a server that no longer starts with its defaults, data lost on restart, a button a person cannot see. This reference has three parts: the first drive, which belongs in the gate within minutes; the run-time checks that come next; and the verify skill, which tells the next agent how to drive the app by hand. The method follows Lauren Tan's pstack `/create-verification-skill` and TesterArmy's e2e generator of the same name.

## The first drive

One script that starts the app, does the main thing a user does, checks the result, and stops the app. Keep it under a minute; it runs on every change, and a `--times 3` proof runs it seven times.

1. **Start it the way the README says.** Use the documented command (`npm start`, `python -m app`, the built binary) with the default settings: no `PORT`, no test flags, no env overrides the README does not tell users to set. If the default port can be taken on this machine, check it is free first and fail with a clear message, rather than moving to another port. A check that always overrides the port never notices that the default start is broken.
2. **Wait until it is usable, not just running.** Poll the page, the health route, or the prompt until it answers with real content, with a deadline (30 seconds is plenty for most apps). Then fail with the last thing you saw.
3. **Do the main action through the real interface.** Click the button in the browser, call the endpoint over HTTP, run the command in a terminal. Use what the README promises: add an item, check out, convert a file.
4. **Check what the user sees and what was stored.** Assert the exact text, count, or total on screen or in the response, against a value the test computes itself ([below](#numbers-the-page-shows)). Then read the side effect back through a second path: reload the page, `GET` the record, read the file written.
5. **Stop what you started**, by the PID you recorded, also when the check fails (`trap` in shell, `finally` in code), and also when va stops the check. On Linux and macOS, a check that runs past its timeout gets SIGTERM, then SIGKILL 5 seconds later; a `finally` block does not run on SIGTERM in Node or Python, so stop the server from a SIGTERM handler too (`process.on("SIGTERM", ...)` in Node, `signal.signal(signal.SIGTERM, ...)` in Python, `trap stop EXIT TERM` in shell). On Windows, va terminates the process tree directly (`taskkill /T /F`), so keep scratch state in a temp folder and clean up stale artifacts on startup. For ad-hoc runs with a deadline, use `va run --timeout <seconds> -- <cmd>` (or the runtime's own timer inside `verify.sh`) rather than GNU `timeout`, which is missing on macOS.

Starting points by surface:

| Surface | First drive |
| --- | --- |
| Web app | Start the server, then Playwright (the repo's own copy if it has one, otherwise `@playwright/test` as a dev dependency) loads the page, does the action, and asserts the result. Check the key control with the bundled on-screen helper ([below](#key-controls-on-screen)). |
| HTTP API | Start the server, then `fetch` or `curl` the main endpoints, including one bad request, and read the side effect back with a second call. |
| CLI | Run the built binary on a real input file, check stdout, the exit code, and the file written. Then one bad input and its exit code. |
| CLI or library users install | The installed copy: pack it, install it into a fresh prefix or venv, and run the installed command, or import it from a scratch project, the way the README shows ([recipes](#installed-the-way-users-get-it)). |
| Game or simulation | Run the documented replay or scenario command and compare its output against a recorded baseline. |

Register it with `va checks add <id> --lane e2e ...` (`register_check`), add it to the gate, and prove it with `va can-fail --check <id> --times 3 --expect "<assertion>" ...` (`check_can_fail`), using a break a user would notice: a handler that no longer saves, a renamed button.

### A web UI gets a browser drive

If users reach a feature through a page, the first drive opens that page in a real browser, even when an HTTP API sits behind it. An API drive misses what the page sends, what it shows, and whether a person can reach the control. Getting a browser adds nothing users install:

- Use the repo's own Playwright if it has one.
- Otherwise keep the drive and its Playwright in their own folder, so the product's dependencies stay as they are. Install it in a new temp folder with scripts off, then copy it into a new `tests/e2e`: `T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts playwright && mkdir -p tests && mkdir tests/e2e && cp -R "$T"/. tests/e2e/`. npm reads the `.npmrc`, `package.json`, and lockfile of the folder it installs into, and in the repo those can choose the package or run a program. `mkdir tests/e2e` fails when anything is already there, so the copy never replaces a repo file or follows a repo link. Name every package the folder needs in that one install. To add one later, move your drive out, delete `tests/e2e`, and install again. If the repo already has a `tests/e2e` that you did not make, install from it the way the repo's README or CI does, and only in a repo whose tests you would run. Put the drive in `tests/e2e/drive.mjs` (Node finds `playwright` from the script's folder), `tests/e2e/node_modules/` in `.gitignore`, and `npm ci --prefix tests/e2e --ignore-scripts --silent` in `verify.sh` before the drive.
- Check for an existing browser before downloading: run `va doctor` or check `$PLAYWRIGHT_BROWSERS_PATH` (Playwright reads it automatically even in a fresh home folder), then fall back to an installed browser via `chromium.launch({ channel: "chrome" })` or a system Chromium binary (`chromium.launch({ executablePath: "/usr/bin/chromium" })`).
- Without a downloaded browser, run Playwright's installer by path, never through npx in the repo: `node tests/e2e/node_modules/playwright/cli.js install chromium`.

A README that says "no dependencies" describes what users install. It is no reason to skip the browser. Mark the drive as not done only when no browser can start on this machine, and give the error.

## Run-time behavior

After the first drive, these find the regressions unit tests miss most often. Add each as its own check, or as steps in the drive script when the app is already running.

### The real entry point

- **Defaults.** At least one check starts the app with no overrides at all, as above.
- **Restart.** Every kind of write a user makes survives a restart, and items made after it stay distinct from the ones before. Follow [Restart and persistence](#restart-and-persistence).
- **Installed the way users get it.** A package users install gets a check that packs it, installs it into a fresh prefix or venv, and runs the installed command. Follow [Installed the way users get it](#installed-the-way-users-get-it).
- **Fresh clone.** For an app users run from a checkout: from a copy with only the tracked files (`git worktree add --detach <tmp>` or `git clone . <tmp>`), run the documented install and start commands, and do the first action. This catches a missing dependency, a file that exists only on your machine, and a data directory that is never created.
- **Empty state.** Start with no data directory, no config file, and an empty database, the way a new user starts.
- **Exit codes and files.** For a CLI, check the exit code of a success, a user error, and a missing file, and that an interrupted write leaves no half-written file.

### Installed the way users get it

Tests that run code from the checkout still pass when the package leaves out a file, names the wrong entry point, or needs a dependency it does not declare. Users then see a crash on the first run. One check catches all three. Use it for anything with a `bin` or a published entry point in `package.json`, a `[project.scripts]` entry or an install step in the README, or a Go `main` package the README tells users to `go install`.

1. **Build it the way it is published.** For npm, `npm pack`. For Python and Go, copy the files git would commit to a temp folder and build from the copy. `pip install .` writes `build/` and `*.egg-info` into the folder it builds, and a file git ignores never reaches users.
2. **Install it into a fresh prefix or venv** in a temp folder, with the install command the README gives, pointed at the local build instead of the registry.
3. **Run the installed command from the temp folder,** never from the repo, where `python -m` and Node's module lookup can load the checkout instead. Run the README's first real example, and check the output, the exit code, and the files written.
4. **Keep your check files out of the package.** In a Python flat layout (the package folder at the repo root), a new top-level folder such as `e2e/` or `checks/` makes setuptools refuse to build. Put the script in `tests/` or `scripts/`, which setuptools skips. Then run the check once and read the build's output.

Save the script as `tests/installed.sh`, add it to `verify.sh`, and register it with `--lane e2e`. Keep it to the install and the README's first example. It packs and installs on every run, so each proof against it pays that cost three times; test the other promises from the checkout, where a run takes a second. To prove it, break what users get: a `files` list or package list that leaves out a folder the command imports, or a renamed entry point.

**npm.** A package with dependencies needs the registry or an npm cache that holds them. For a library without a `bin`, install the tarball into a scratch project (`npm init -y`, then `npm install "$tmp/$tarball"`) and import it the way the README does.

```bash
#!/usr/bin/env bash
# mytool as npm users get it: packed, installed into a fresh prefix, and run outside the checkout.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tarball=$(cd "$repo" && npm pack --silent --pack-destination "$tmp" | tail -n 1)
npm install --global --prefix "$tmp/prefix" "$tmp/$tarball" --no-audit --no-fund >/dev/null
cd "$tmp"
# The README's first example, run with the installed command:
"$tmp/prefix/bin/mytool" --version
```

**pip.** The script builds from the files git would commit, tracked and new, without ignored or deleted files, laid over a clone of the repo's history, so a version taken from git tags (setuptools-scm, hatch-vcs) comes out as it does in the checkout. Debian and Ubuntu ship Python without `ensurepip` unless `python3-venv` is installed, so it falls back to `uv`. pip fetches the build backend (setuptools) unless it is cached. If the README says `pipx install`, install with `PIPX_HOME="$tmp/pipx" PIPX_BIN_DIR="$tmp/bin" pipx install "$tmp/src"` and run `"$tmp/bin/mytool"`.

```bash
#!/usr/bin/env bash
# mytool as pip users get it: built from the files git would commit, installed into a fresh venv, and run outside the checkout.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q --no-checkout "$repo" "$tmp/src"
(cd "$repo" && git ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' f; do if [ -f "$f" ]; then printf '%s\0' "$f"; fi; done |
  tar -cf - --null -T -) | tar -xf - -C "$tmp/src"
git -C "$tmp/src" add -A
if python3 -m venv "$tmp/venv" >/dev/null 2>&1; then
  "$tmp/venv/bin/python" -m pip install --quiet "$tmp/src"
else
  rm -rf "$tmp/venv"
  uv venv --quiet "$tmp/venv"
  uv pip install --quiet --python "$tmp/venv/bin/python" "$tmp/src"
fi
cd "$tmp"
# The README's first example, run with the installed command, or with "$tmp/venv/bin/python" -m mytool:
"$tmp/venv/bin/mytool" --help
```

**go install.** A copy of the files git would commit, tracked and new, without ignored or deleted files. `go install <module>@<version>` refuses a module whose `go.mod` has `replace` or `exclude` directives, and never uses a `vendor/` folder, while `go install ./cmd/mytool` in the checkout accepts both. So the script checks for the directives and builds with `-mod=mod`.

```bash
#!/usr/bin/env bash
# mytool as go install users get it: built from the files git would commit, and run outside the checkout.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/src"
(cd "$repo" && git ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' f; do if [ -f "$f" ]; then printf '%s\0' "$f"; fi; done |
  tar -cf - --null -T -) | tar -xf - -C "$tmp/src"
if grep -Eq '^[[:space:]]*(replace|exclude)([[:space:]]|\()' "$tmp/src/go.mod"; then
  echo "go.mod has replace or exclude directives, so go install <module>@<version> fails for users" >&2
  exit 1
fi
(cd "$tmp/src" && GOBIN="$tmp/bin" go install -mod=mod ./cmd/mytool)
cd "$tmp"
# The README's first example, run with the installed command:
"$tmp/bin/mytool" --version
```

### Restart and persistence

A restart check that creates data, restarts, and finds the data again misses the usual bugs: an edit or a delete that was never saved, and a new item that gets an id an old item already has, such as a counter that starts again from the number of items. Make every kind of write before the restart, and write again after it.

1. **Start clean, the README's way.** Use the documented start command, with no data yet. If the default data location is in the repo or the home folder, use the setting the README documents, such as `DATA_FILE` or `--data-dir`, to point it inside a temp folder that does not exist yet. A new user has no data folder, and the check never touches real data.
2. **Before the restart, make every kind of write a user can,** through the interface the user has: the page for a web app, since a page can send the wrong request, and the API for an API. Create four items, edit one, toggle or complete one, and delete one from the middle, not the newest. Read the whole state back the way a user sees it, with ids, names, states, and order. Keep it as `before`.
3. **Stop it the way a user does.** Send SIGINT, as Ctrl-C does, or SIGTERM, as a service manager does, and wait for the process to exit. When the start command is a wrapper such as `npm start`, start it in its own process group (`spawn(..., { detached: true })` in Node) and signal the group (`process.kill(-child.pid, "SIGINT")`), or the server under it keeps running. If the README promises that a saved change survives a crash, also run it once with SIGKILL right after a write returns.
4. **Start it again** with the same command and the same data, and wait until it is usable.
5. **Everything is still there, exactly.** The state equals `before`: the edit and the toggle kept, the deleted item still gone, nothing duplicated.
6. **New items stay new.** Create one more. Its id differs from every id issued before the restart, the deleted item's included. Then change only the new item, and check that no old item changed with it.
7. **Restart once more,** and check that the writes made after the first restart are there too.

If the README says data does not survive a restart, check that instead: after a restart the app starts empty and works.

```js
const api = async (path, init = {}) => {
  const r = await fetch(base + path, { ...init, headers: { "content-type": "application/json" } });
  assert.ok(r.ok, `${init.method ?? "GET"} ${path} answered ${r.status}`);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
};
const add = (title) => api("/api/tasks", { method: "POST", body: JSON.stringify({ title }) });
const change = (id, fields) => api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify(fields) });

let app = await start(); // the README's command, data in a temp folder that does not exist yet
const made = [await add("one"), await add("two"), await add("three"), await add("four")];
await change(made[0].id, { title: "one, edited" });
await change(made[1].id, { done: true });
await api(`/api/tasks/${made[2].id}`, { method: "DELETE" }); // from the middle, not the newest
const before = await api("/api/tasks");
await stop(app); // SIGINT to its process group, then wait for exit

app = await start();
assert.deepEqual(await api("/api/tasks"), before);
const fresh = await add("five");
assert.ok(!made.some((t) => t.id === fresh.id), `id ${fresh.id} was already used before the restart`);
await change(fresh.id, { done: true });
assert.deepEqual((await api("/api/tasks")).filter((t) => t.id !== fresh.id), before); // no old item changed
await stop(app);
```

In a browser app, do the same steps through the page, and read `before` from what it shows: the text, the checked state, and the id the page puts on each item if it has one. For state the page keeps in the browser, such as `localStorage`, reload the page and also open a second page in the same browser context; a new context is a new user and starts empty.

### Key controls on screen

A browser test can click a button that a person cannot see. Playwright scrolls any box to reach an element, even a box with `overflow: hidden` that a person cannot scroll. So `toBeVisible()`, `toBeInViewport()`, and `click()` all pass on a Checkout button that the layout clips away. A hit test at the button's centre passes too if anything called `scrollIntoViewIfNeeded()` or clicked inside the box first, because that scrolled the clipping box. Do not write this check yourself. Use the one this skill ships:

1. Copy [`scripts/onscreen.mjs`](../scripts/onscreen.mjs) from this skill's folder into the repo unchanged, for example to `e2e/onscreen.mjs`. In a TypeScript repo, also copy [`scripts/onscreen.d.mts`](../scripts/onscreen.d.mts) next to it. It works with `@playwright/test`, `playwright`, and `playwright-core`.
2. List the controls a user must reach: the main call to action, the submit button, the navigation, the close button on a dialog.
3. Fill the page the way real use does first: many items, long names, an error message showing. Clipping shows only on a full page.
4. Check each control with `expectOnScreen`. It checks at 1280 × 800 and 360 × 740 and puts the window size back. When a person could not see or press the control, it throws an error that names the window size and the cause, such as the box that cuts the control off or the element that covers it.
5. Press the main controls with `pressOnScreen`, a real mouse click at the control's centre, and check the result as in the first drive.

```js
import { expectOnScreen, pressOnScreen } from "./onscreen.mjs";

for (const add of await page.getByRole("button", { name: "Add to cart" }).all()) await add.click();
const checkout = page.getByRole("button", { name: "Checkout" });
await expectOnScreen(checkout);
await pressOnScreen(checkout);
await expect(page.getByRole("status")).toHaveText(/^Thank you! Order #\d+ is paid/);
```

The helper first puts every box a person cannot scroll back to its start, so an earlier scroll or click cannot hide a clipped control. Then it scrolls only what a person can scroll: the page, and boxes with `overflow: auto` or `scroll`. It tries every scroll position of each, so a Checkout in a sticky cart that comes into view at the end of a long list passes. Then it asks the browser which element is on top at the control's centre and at four points around it, and what is painted over it there, including a layer with `pointer-events: none` that a hit test skips. It fails a control that is cut off, covered, outside the window, not rendered, see-through, disabled, or that ignores clicks.

It also fails a control under 24x24 px, the WCAG 2.2 minimum target (2.5.8), unless one of the exceptions WCAG lists applies that the page shows: a link in a sentence, a browser-default control the page has not resized (an unstyled button, checkbox, or select), or a small target with room around it (a 24 px circle on its centre meets no other target). Under 8 px on a side a control fails whatever is around it. Pass `{ scroll: false }` when the control must show without any scrolling, and `{ allowDisabled: true }` to check a control that is meant to be disabled. Pass a lower `minSize` only for the two exceptions a page cannot show: another control on the page does the same and meets the size, or the size is essential or legally required.

When it fails on a page you think is fine, read the message before you change anything. It names the cause in the page. Fix the page, or keep the failure as a [repro check](../SKILL.md#5-found-defects-become-repro-checks). Never loosen the helper, and never replace it with `toBeVisible()`.

### Numbers the page shows

A checkout that completes says nothing about whether the total on the page is right. Each price, total, count, and date a user reads is a promise. Check each one against a value the test computes itself.

1. **Compute the expected value in the test, from the README's rule.** Write the rule in a few lines, in whole cents or other integers. Never import the app's own function for it: when that function breaks, the expected value breaks the same way and the check still passes.
2. **Pick inputs that tell the rules apart.** One item at quantity one gives the same total under most wrong rules. Use several lines and quantities above one. Compute the likely wrong answers too, such as rounding each line instead of the total, or rounding down, and assert that the right answer differs from each. If one matches, change the input.
3. **Assert the exact text.** `$10.15`, not a regular expression that matches any amount, and not only that the element exists. Check every number on the page, including the prices in a product list, not only the totals.
4. **Read it back a second way.** Compare the page's total with what the server stored or charged, through its API or its database. That does not replace step 1, since both come from the app, but it catches a page and a server that compute differently.
5. **Counts.** After adding, completing, filtering, and deleting, the count on the page must equal the count the test kept. Check it under each filter.
6. **Dates and times.** Fix the clock (`page.clock.setFixedTime()` in Playwright, or the app's own clock setting) and the time zone (`timezoneId` in the browser context, `TZ` for a server). Then assert the exact text, for a date near midnight or at the end of a month, where zone and off-by-one mistakes show.

```js
// README: "Sales tax is 7.25% of the subtotal, rounded half up to the cent, once."
const cart = [{ price: 199, qty: 3 }, { price: 349, qty: 1 }];
const tax = (cents) => Math.floor((cents * 725 + 5000) / 10000); // half up, in integers
const subtotal = cart.reduce((sum, l) => sum + l.price * l.qty, 0);
const right = tax(subtotal);
// This cart tells the README's rule from the likely wrong ones.
expect(right).not.toBe(cart.reduce((sum, l) => sum + tax(l.price * l.qty), 0)); // rounded per line
expect(right).not.toBe(Math.floor((subtotal * 725) / 10000)); // rounded down
const money = (cents) => `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
await expect(page.getByTestId("tax")).toHaveText(money(right)); // $0.69
await expect(page.getByTestId("total")).toHaveText(money(subtotal + right)); // $10.15
```

### Under load and over time

- **Concurrent requests.** Send the same request several times at once (`Promise.all` of 10 `fetch` calls), and check the invariant the README promises: a count that never goes below zero, one side effect per idempotency key, no lost update.
- **Retries and timeouts.** If the app retries, make the dependency fail once and check the retry happens once, with the same key.
- **Time.** If behavior depends on time (expiry, leases, backoff), drive it with the app's own clock setting or a short configured interval, never a long sleep.
- **Errors.** Send a bad input through the real interface and check the error the user sees and that the app keeps serving.

## Write the verify skill

A verify skill is a project-local skill that any agent can follow to launch the app, check that it is worth driving, use a feature the way a user does, and keep evidence. The gate catches regressions on its own; the skill lets the next agent prove a change by hand and add checks without starting over. Write it from what your drives already taught you.

### 1. Interview the repo, not the person

Answer these from the code. Ask the person only what you cannot observe.

| Question | Where to look | What it decides |
| --- | --- | --- |
| Surface | `va survey` (`survey_repo`) surfaces, README, routes, `bin`, menus | One skill per primary surface. Name the others for a later run. |
| Run | dev and start scripts, Makefile, README quick start, Dockerfile, Procfile | The Launch command. Prefer a production build when a dev server compiles routes on first visit, since that reads as broken to an agent. Launch must reach a usable state from an empty data directory, including migrations and seed data. |
| Drive | existing Playwright, Cypress, or e2e specs; PTY helpers; debug ports; curl-able endpoints | Existing harnesses first: their selectors, seeds, and sign-in steps are the best source. Then a generic recipe from the table below. |
| Observe | screenshots, video, traces, terminal output, response bodies, logs, DB rows, files written | What the Evidence section captures and where. |
| Isolate | ports, data dirs, profiles, simulators | Whether two instances can run side by side. If not, the skill says so and refuses to drive an instance it did not start. |
| Name | package or repo name | `verify-<app>`, lowercase, no scope. |

If a `verify-<app>` skill already exists, read it before writing. Keep its files, add what the map lacks, and change a file only where the app contradicts it.

### 2. Drive recipes by surface

| Surface | Drive with | Evidence |
| --- | --- | --- |
| Web app | The repo's Playwright or Cypress setup if present. Otherwise Playwright for scripted drives, installed in its own folder as [A web UI gets a browser drive](#a-web-ui-gets-a-browser-drive) says, or TesterArmy e2e (the `e2e` package, installed the same way, then `tests/e2e/node_modules/.bin/e2e init`) for plain-English `agent.act` steps with exact `expect` assertions and an MCP server for live driving. | Screenshot after each meaningful step, a video of the journey (`video: 'on'`), and the side effect (row, request, file). Keep the trace on this machine for debugging: it holds every request's cookies and headers, so `va attach` (`record_artifact`) refuses it. |
| Browser game or canvas app | A test harness route such as `/?harness` that exposes pause, step one frame, place an entity at exact coordinates, set a seed or CPU level, and read a state hash. Drive it with Playwright `page.evaluate`. Add test-only stages or levels that never ship, such as a hazard testbed with one of each hazard. | Screenshots at named frames, a short video, and the state hash at each step. |
| HTTP API or service | Start it with the documented command, wait for the health route, then call real endpoints with `curl` or `fetch`. TesterArmy e2e's `web()` target can start and stop it for you. | Request, response status and body, and the side effect in the database or queue, read back through a second path. |
| MCP server | Build once, then start the server with its launch command and connect an MCP client, the way an agent does. From the shell: install the inspector in its own folder, the way the browser drive installs Playwright (`T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts @modelcontextprotocol/inspector && mkdir -p tests && mkdir tests/e2e && cp -R "$T"/. tests/e2e/`), run `tests/e2e/node_modules/.bin/mcp-inspector --cli <launch command> --method tools/list`, then `--method tools/call --tool-name <tool> --tool-arg key=value` for each tool. In a script: the TypeScript SDK's `Client` with `StdioClientTransport`, or the Python SDK's `ClientSession` with `stdio_client`. For a server over HTTP, connect to its URL instead (`--transport http`). Call each tool with real arguments, and once with a bad one. | The tool list, each request and response as JSON, the error a bad argument returns, and the side effect a tool claims (a file written, a row, an outside API call), read back another way. |
| CLI or TUI | Build once, then each drive in its own PTY or tmux session (`tmux new-session -d -s va-<id>`, `tmux send-keys`, `tmux capture-pane -p`). Record with asciinema when a replay helps. | The command, stdout, stderr, exit code, and files written, saved as a transcript. |
| Electron | Playwright's `_electron.launch`. | Same as web, plus the main-process log. |
| Tauri | `tauri-driver` (WebDriver). | Same as web. |
| Native macOS | Build the `.app`, launch it with `open -n`, drive it with XCUITest or AppleScript and the accessibility API (`osascript`, System Events), capture with `screencapture -x` and `screencapture -v` for video. For apps that change system settings (power, network, privileges), prove it in a throwaway VM (Tart or UTM), never only on your own machine. TesterArmy e2e has no native desktop engine yet. | Screenshots, a screen recording, and the system state the app changed (`pmset -g`, `networksetup`, `launchctl print`), read before and after. |
| iOS or Android | TesterArmy e2e's mobile engine, or Maestro flows, on a simulator or emulator. | Screenshots and video from the device, plus backend side effects. |
| Library | A scratch consumer project that installs the built package and calls the public API the way a user would. The `examples/` directory is a good start. | The consumer's output and exit code. |

Prefer stable handles: ARIA roles and accessible names, labels, `data-testid`, route paths, prompt strings. Avoid coordinates and tab order unless the surface is a canvas, where the harness provides exact positions.

### 3. Write the skill

Write `.agents/skills/verify-<app>/SKILL.md`. If the repo has `.claude/skills/` or `.gemini/skills/`, add a relative symlink pointing at `../../.agents/skills/verify-<app>` so Claude Code and Gemini CLI find it there too (Codex, Cursor, and Gemini CLI also read `.agents/skills/` directly). Use [verify-skill-template.md](verify-skill-template.md) as the shape. Every section says what the interview found; no placeholders survive.

- **Frontmatter.** `name: verify-<app>` and a `description` that names the app, the surface, and when to use it. Without frontmatter the skill never registers.
- **Launch.** The exact command, the ports and env it needs, what seeds the data, and the line or request that shows it is ready. Ready means usable, not just that a process answers: a database health check can pass while its init scripts still run. Include teardown. For a short-lived CLI, launch means build once, then a fresh isolated session per drive.
- **Doctor.** One read-only check that answers "is this instance worth driving?": process up, right build, port owned by this run, auth valid. Run it first, and again after anything surprising.
- **Drive.** The harness recipe with real selectors and commands from this repo.
- **Evidence.** What a proof keeps and where it goes, and the proof standards: the real user path, the action and the resulting state, side effects checked in their store, mocks only where a production boundary already isolates the external system.
- **Cleanup.** Stop what this run started, never by process name. Remove scratch state. Never remove evidence, and name where it lives.
- **Helpers.** Any script the skill ships is executable, and the skill body shows how to call it. When agents keep writing throwaway scripts to click through the app, build a small control CLI instead: a few composable commands, `--json` output, `--dry-run` on anything destructive, and errors that say what to do.

With little time left, write Launch, Drive, and Cleanup from the first drive's script, and say in the skill which sections are missing.

### 4. Seed the feature map

Create `features/README.md` and one file per user-facing feature, starting with the top three to five from routes, navigation, commands, or docs. Follow [feature-map-example/](feature-map-example/). Each feature file has exactly these H2 sections, written from the user's point of view:

1. `Sub-features`: short ids, one line each.
2. `How to get to it (user POV)`: every entry point a user has.
3. `Driving it with <harness>`: starts with `Preconditions:`, then labeled bullets pairing each user action with the exact command and the observable result.
4. `Gotchas`: what wastes or invalidates a run, and what reads as broken but is not.

If the seed data lacks a precondition a journey needs, the journey reports a failure and the reason goes in `Gotchas`. Never weaken a journey to make it pass. A proof that drives one convenient entry point is incomplete when the map lists others.

### 5. Prove the skill once

Follow it end to end as the next agent would: Launch, Doctor, drive one mapped feature, capture evidence with `va attach` (`record_artifact`), Cleanup, then confirm the evidence still exists at its named location. A cleanup that eats the proof fails this step. Run Cleanup after every failed attempt too, so broken runs do not strand ports and processes. A skill that was never executed is a draft.

If you proved it in a stand-in (a container instead of a fresh VM, a local stack instead of staging), list every setup step the stand-in did that the real target will not. Those stay unverified until a run on the real target.

Register any scripted drive (a smoke spec, a replay, a harness script) with `va checks add <id> --lane e2e ...` (`register_check`), add it to the gate, verify stability with `va run --check <id> --repeat 3`, then `va can-fail` (`check_can_fail`) it with a break a user would notice, `--times 3`, and `--expect` set to the failure a user would see.

## Flaky checks

A flaky check passes and fails on the same code. Its result is not evidence either way: a pass can be luck, and a failure can be noise. At Google, about 84% of the pass-to-fail transitions in CI involved a flaky test, so people learn to ignore red, and real bugs go with it.

- **A pass that needed a retry is not a pass.** Collect evidence with retries off (`--retries 0` in Playwright and TesterArmy e2e). Where CI retries, add `--fail-on-flaky-tests` (Playwright 1.52 and later) so a pass on retry fails the run, or report every test the runner marks flaky.
- **Measure before you register.** In Luo et al.'s study of flaky tests, 78% were flaky from the day they were written. A proof with `--times 3` runs the check seven times (three clean, three broken, and one final check after restoring). Before registering a new or suspect check, measure its pass rate directly with `va run --repeat 10 -- <command>` (or `--repeat 5` for slow drives); once registered, use `va run --check <id> --repeat 10` (`run_check` with `repeat` in MCP). `va run --repeat` prints the pass rate, exits non-zero if any attempt fails or disagrees, and flags the check as flaky in `va report` even if a later single run passes. You can also repeat inside the test runner by path (`node_modules/.bin/playwright test tests/checkout.spec.ts --repeat-each 10 --retries 0`, or `node_modules/.bin/e2e run <file> --repeat-each 10 --retries 0`). Ten passes out of ten is the bar. Nine is a flaky check.
- **Find the cause; do not add a sleep.** The most common causes are a fixed delay where the test should wait for a condition, concurrency, and dependence on test order. Wait for the element or value you are about to use (`await expect(locator).toBeVisible()`, `await expect.poll(() => read()).toBe(want)`), give each test its own data, and make each test pass when run alone.
- **An agent judgment is not a check.** A step that asks a model whether the screen looks right can answer differently next run. Pair it with an exact assertion, and register only runs that call no model, or that replay recorded steps with e2e's `--strict-cache`.
- **Never quarantine, skip, or retry a check into green.** Google warns that quarantining "could easily mask a real race condition or some other bug in the code." Take a flaky check out of the gate, report it as a finding with its pass rate (`va note --kind finding ...` / `record_note`), and do not count it as evidence.
- **Re-prove a test a healer agent changed.** Playwright's healer replays a failing test, patches locators, waits, or data, and "Re-runs the test until it passes or until guardrails stop the loop." A healed test can pass for the wrong reason, so run `va can-fail` (`check_can_fail`) on it again with the break it is meant to catch. The healer can also mark a test skipped "if the healer believes that functionality is broken." A skipped test is a claim that the app is broken: reproduce it and report it, and do not count it as passing.

## Converting video to a GIF for a PR

```bash
ffmpeg -y -i run.webm -vf "fps=12,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse" run.gif
```

Then `va attach` (`record_artifact`) the GIF. GitHub renders GIFs inline in PR bodies; it links videos.
