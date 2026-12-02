# Formal models

TLA+ models of the parts of Verify Anything that are protocols rather than single functions. TLC checks every reachable state of each model within the bounds its config sets.

Run them all with `npm run formal`, or one with `node scripts/tlc.mjs specs/<name>`. TLC runs with a local `java` if you have one, otherwise in Docker. The script downloads the pinned `tla2tools.jar` (v1.7.4) to `~/.cache/verifyanything/` on first use and checks its SHA-256.

## Layout

- `specs/<name>/<Module>.tla`: the model. Each action names the function in `src/` it stands for. Name functions, not line numbers, which drift.
- `specs/<name>/<Module>.cfg`: the main config. TLC must find no error.
- `specs/<name>/<Module>.<bug>.cfg`: a seeded-bug config. It switches a bug on, usually through a constant, and its first line says which property TLC must report as broken:

  ```
  \* expect: violation NoLostEdits
  ```

  The run fails if TLC passes a seeded-bug config, or if a different property breaks. That keeps each model honest: it can fail, and for the reason it claims.

## What a passing model proves

TLC proves the model, not the TypeScript, and only up to the bounds in the config (for example two files and two concurrent runs). Each spec's own README says which code it models, what its bounds are, and which tests tie it back to the code.
