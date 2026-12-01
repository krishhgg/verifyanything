# Template: .agents/skills/verify-<app>/SKILL.md

Replace every angle-bracket item with what the interview found. Delete any line that does not apply. A finished skill has no angle brackets left.

````markdown
---
name: verify-<app>
description: Launch <App> and drive its <surface> the way a user does, to prove a change works and capture screenshots, video, or transcripts. Use before opening a PR that changes <what users see>, to reproduce a reported bug, or when asked to verify <App>.
---

# Verify <App>

Read `features/README.md` before driving anything. Each feature file there is the recipe for one user-facing feature.

## Launch

```bash
<exact install command, once>
<exact launch command, with env vars and port>
```

Ready when <the log line, prompt, or request that proves it is usable, not just running>. Data lives in <dir>; start from an empty one per run: <how>. Seed with <command>.

Two instances <can / cannot> run side by side: <why, and the port or data-dir rule>.

## Doctor

```bash
<one read-only command>
```

Healthy output: <what it prints>. Run this before the first drive and after anything surprising. Never drive an instance this run did not start.

## Drive

<Harness and how to call it, with real selectors or commands from this repo.>

```bash
<example drive command>
```

Stable handles: <roles and names, test ids, routes, prompt strings>.

## Evidence

Save proof to `<path>` and record each file with `va attach <file> --label "<what>" --feature <id> --proves "<one sentence>"` (or the `record_artifact` tool).

- Capture the user action and the resulting state, not only the final screen.
- Check side effects in their store: <rows, files, messages, and how to read them back>.
- Mocks only where a production boundary already isolates the external system: <which>.

## Cleanup

```bash
<stop what this run started, by PID or session name>
<remove scratch data>
```

Never kill by process name. Never delete `<evidence path>`.

## Helpers

<Each script, what it does, and how to call it. Scripts are executable.>
````
