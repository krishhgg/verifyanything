// On Windows, Node reads an absolute path such as C:\repo\dist\core\survey.js as a URL whose scheme is "c:" and
// refuses to load it (ERR_UNSUPPORTED_ESM_URL_SCHEME). The bench scripts load the build at run time, so each of
// those loads has to pass a file URL. Run with `node --test bench/imports.test.mjs` after `npm run build`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

test("every run-time load in bench/ goes through distModule", () => {
  const loads = [];
  for (const f of readdirSync(here).filter((name) => name.endsWith(".mjs"))) {
    const text = readFileSync(join(here, f), "utf8");
    for (const m of text.matchAll(/await import\(([^\n]*)/g)) loads.push({ file: f, arg: m[1] });
  }
  assert.ok(loads.length >= 4, `expected the bench scripts to load the build at run time, found ${loads.length} loads`);
  // A relative specifier in quotes resolves against the importing file, so it is safe too.
  const paths = loads.filter((l) => !l.arg.startsWith("distModule(") && !/^["']\.\.?\//.test(l.arg));
  assert.deepEqual(paths, [], "pass distModule(name), a file URL, not a path");
});

test("distModule gives a file URL that loads the built module", async () => {
  const { distModule } = await import("./common.mjs");
  assert.equal(new URL(distModule("glob.js")).protocol, "file:");
  const { matchesGlob } = await import(distModule("glob.js"));
  assert.equal(typeof matchesGlob, "function");
});
