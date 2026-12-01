# Pantry verification map

This is a worked example for a fictional web app, Pantry, that tracks what is in your kitchen. A real map lives at `.agents/skills/verify-<app>/features/` in the target repo. Read the index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- Pantry runs at `http://127.0.0.1:5199` from `npm run build && npm run preview -- --port 5199`.
- `PANTRY_DB=/tmp/pantry-verify-$RUN_ID.sqlite` so runs never share state.
- `npm run seed -- --db "$PANTRY_DB"` loads the items `Rice` (2 kg) and `Olive oil` (1 bottle).
- `curl -fsS http://127.0.0.1:5199/api/health` returns `{"ok":true,"db":"ready"}`.

## Driving conventions

- Start every recipe from the baseline unless its preconditions say otherwise.
- Use ARIA roles and accessible names, not CSS selectors.
- Restore seeded data after a mutation. Never delete files under `.verify/`.

## Proof

- UI proof is a screenshot with the page heading visible, plus the network response that changed state.
- Mutation proof reads the stored value back through a second path (`sqlite3 "$PANTRY_DB"` or the API).
- Report an unreachable entry point with the command you tried and the precondition that was missing. Do not report a skipped entry point as verified through a different one.

## Features

| Feature | File | Entry points | Scripted check |
| --- | --- | --- | --- |
| Add an item | [add-item.md](./add-item.md) | toolbar button, `a` shortcut, API | `e2e/add-item.spec.ts` |
