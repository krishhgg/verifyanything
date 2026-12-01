import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../src/store.js";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "tasks-"));
  return { store: createStore(join(dir, "tasks.json")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("adds and lists tasks", () => {
  const { store, cleanup } = tempStore();
  store.add("buy milk");
  store.add("walk dog");
  assert.deepEqual(store.list().map((t) => t.title), ["buy milk", "walk dog"]);
  cleanup();
});

test("marks a task done", () => {
  const { store, cleanup } = tempStore();
  const t = store.add("buy milk");
  assert.equal(store.setDone(t.id, true).done, true);
  cleanup();
});

test("clears a completed task", () => {
  const { store, cleanup } = tempStore();
  const a = store.add("a");
  store.add("b");
  store.setDone(a.id, true);
  assert.deepEqual(store.clearCompleted().map((t) => t.title), ["b"]);
  cleanup();
});
