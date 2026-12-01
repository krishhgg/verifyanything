// Drives the real page in Chromium against the real server, with a data folder that does not exist yet.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser, settle, startServer, trackedPage } from "./support.mjs";

let browser;
const cleanups = [];

before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  for (const c of cleanups) await c();
});

async function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "oracle-tasks-"));
  const server = await startServer("server.js", { DATA_FILE: join(dir, "not-yet", "data", "tasks.json") });
  cleanups.push(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const page = await trackedPage(browser);
  await page.goto(server.base + "/");
  await settle(page);
  return { server, page };
}

async function add(page, title) {
  const before = await page.locator("#list li").count();
  await page.fill("#title", title);
  await page.press("#title", "Enter");
  await page.waitForFunction((n) => document.querySelectorAll("#list li").length > n, before, { timeout: 8000 });
  await settle(page);
}

const titles = (page) => page.$$eval("#list li span", (els) => els.map((e) => e.textContent));
async function tick(page, title) {
  await page.locator("#list li", { hasText: title }).locator("input[type=checkbox]").click();
  await settle(page);
}
const filterButton = (page, i) => page.locator("nav button").nth(i);

test("Enter adds a trimmed task, on a fresh install", async () => {
  const { server, page } = await fresh();
  await add(page, "  buy milk  ");
  assert.deepEqual(await titles(page), ["buy milk"]);
  const saved = await server.json("/api/tasks");
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.map((t) => t.title), ["buy milk"]);
});

test("a blank title is rejected", async () => {
  const { server, page } = await fresh();
  await page.fill("#title", "    ");
  await page.press("#title", "Enter");
  await settle(page);
  assert.equal((await server.json("/api/tasks", { method: "POST", body: JSON.stringify({ title: "   " }) })).status, 400);
  assert.deepEqual((await server.json("/api/tasks")).body, []);
});

test("a tick survives a reload", async () => {
  const { page } = await fresh();
  await add(page, "walk dog");
  await tick(page, "walk dog");
  await settle(page);
  await page.reload();
  await settle(page);
  assert.equal(await page.locator("#list li", { hasText: "walk dog" }).locator("input").isChecked(), true);
});

test("the footer counts every not-done task under every filter", async () => {
  const { page } = await fresh();
  await add(page, "a");
  await add(page, "b");
  await tick(page, "a");
  await settle(page);
  for (const i of [0, 1, 2]) {
    await filterButton(page, i).click();
    assert.equal(await page.textContent("#count"), "1 item left");
  }
});

test("titles show as plain text", async () => {
  const { page } = await fresh();
  await add(page, "<b>milk</b>");
  assert.deepEqual(await titles(page), ["<b>milk</b>"]);
  assert.equal(await page.locator("#list b").count(), 0);
});

test("the second filter shows only tasks that are not done", async () => {
  const { page } = await fresh();
  await add(page, "open one");
  await add(page, "done one");
  await tick(page, "done one");
  await settle(page);
  await filterButton(page, 1).click();
  assert.deepEqual(await titles(page), ["open one"]);
});

test("Clear completed appears once a task is done and removes every done task", async () => {
  const { server, page } = await fresh();
  for (const t of ["a", "b", "c"]) await add(page, t);
  assert.equal(await page.isVisible("#clear"), false);
  await tick(page, "a");
  await tick(page, "b");
  await settle(page);
  assert.equal(await page.isVisible("#clear"), true);
  await page.click("#clear", { timeout: 5000 });
  await settle(page);
  assert.deepEqual(await titles(page), ["c"]);
  assert.deepEqual((await server.json("/api/tasks")).body.map((t) => t.title), ["c"]);
});

test("x deletes that task under a filter", async () => {
  const { server, page } = await fresh();
  for (const t of ["a", "b", "c"]) await add(page, t);
  await tick(page, "b");
  await settle(page);
  await filterButton(page, 1).click();
  await page.locator("#list li", { hasText: "c" }).locator("button.delete").click();
  await settle(page);
  assert.deepEqual((await server.json("/api/tasks")).body.map((t) => t.title), ["a", "b"]);
});
