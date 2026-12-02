import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { freePort, launchBrowser, removeDir, request, startServer, tempDir } from "./support.mjs";

let server;
let data;
let browser;

before(async () => {
  data = tempDir("staff-oracle-");
  server = await startServer("node", ["server.js"], { port: await freePort(), env: { DATA_FILE: join(data, "staff.json") }, ready: "/api/people" });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
  removeDir(data);
});

async function open(viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector("body[data-ready]");
  return { page, close: () => context.close() };
}

const find = async (q) => (await request(server.port, "GET", `/api/staff?q=${encodeURIComponent(q)}`)).json.items;

test("add a person through the labelled form", async () => {
  const { page, close } = await open();
  try {
    await page.click("#add");
    await page.getByLabel("Name").fill("Priya Nair");
    await page.getByLabel("Email").fill("priya.nair@example.com");
    await page.getByLabel("Role").selectOption("editor");
    await page.getByLabel("Start date").fill("2025-04-14");
    await page.getByLabel("Hours per week").fill("36");
    await page.getByLabel("Manager").selectOption({ label: "Maya Patel" });
    await page.getByLabel("Notes").fill("Starts in the Lisbon office.");
    assert.equal(await page.textContent("#notes-count"), "28 / 500");
    await page.getByRole("button", { name: "Save" }).click();
    await page.waitForFunction(() => document.getElementById("status").textContent === "Saved Priya Nair.", null, { timeout: 5000 });
    const [p] = await find("priya");
    assert.deepEqual([p.role, p.startDate, p.hours, p.active, p.notes], ["editor", "2025-04-14", 36, true, "Starts in the Lisbon office."]);
    assert.equal((await find("maya"))[0].id, p.managerId);
  } finally {
    await close();
  }
});

test("a refused save shows each error next to its field and saves nothing", async () => {
  const { page, close } = await open();
  try {
    const before = (await request(server.port, "GET", "/api/staff")).json.total;
    await page.click("#add");
    await page.fill("#name", "Dup Licate");
    await page.fill("#email", "ann.lee@example.com");
    await page.fill("#hours", "61");
    await page.click("#save");
    await page.waitForFunction(() => document.getElementById("email-error").textContent.length > 0, null, { timeout: 5000 });
    assert.match(await page.textContent("#email-error"), /already used by Ann Lee/);
    assert.ok((await page.textContent("#hours-error")).length > 0);
    assert.equal(await page.getAttribute("#email", "aria-invalid"), "true");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "email");
    assert.equal(await page.isVisible("#email-error"), true);
    assert.equal((await request(server.port, "GET", "/api/staff")).json.total, before);
  } finally {
    await close();
  }
});

test("editing keeps every field, and unticking Active saves it", async () => {
  const { page, close } = await open();
  try {
    await page.getByRole("button", { name: "Edit Gustav Berg" }).click();
    await page.waitForFunction(() => document.getElementById("name").value === "Gustav Berg");
    assert.equal(await page.inputValue("#role"), "admin");
    assert.equal(await page.isChecked("#active"), true);
    await page.fill("#hours", "30");
    await page.uncheck("#active");
    await page.click("#save");
    await page.waitForFunction(() => document.getElementById("status").textContent === "Saved Gustav Berg.", null, { timeout: 5000 });
    const [g] = await find("gustav");
    assert.deepEqual([g.role, g.hours, g.active, g.email], ["admin", 30, false, "gustav.berg@example.com"]);
  } finally {
    await close();
  }
});

test("a slow answer for the person you clicked first never fills the form for the second", async () => {
  const { page, close } = await open();
  try {
    await page.route("**/api/staff/s007", async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    await page.getByRole("button", { name: "Edit Gustav Berg" }).click();
    await page.getByRole("button", { name: "Edit Hana Sato" }).click();
    await page.waitForTimeout(1500);
    assert.equal(await page.inputValue("#name"), "Hana Sato");
    assert.equal(await page.textContent("#form-title"), "Edit Hana Sato");
  } finally {
    await close();
  }
});

test("Next walks to the last page and stops there", async () => {
  const { page, close } = await open();
  try {
    const { total, pages } = (await request(server.port, "GET", "/api/staff")).json;
    assert.ok(pages >= 3);
    for (let n = 2; n <= pages; n++) {
      assert.equal(await page.isDisabled("#next"), false, `Next is off on page ${n - 1} of ${pages}`);
      await page.click("#next");
      await page.waitForFunction((t) => document.getElementById("page-info").textContent.startsWith(t), `Page ${n} of`);
    }
    assert.equal(await page.textContent("#page-info"), `Page ${pages} of ${pages} (${total} people)`);
    assert.equal(await page.isDisabled("#next"), true);
    assert.equal(await page.isDisabled("#prev"), false);
    assert.equal(await page.locator("#rows tr").count(), total - 10 * (pages - 1));
  } finally {
    await close();
  }
});

test("a slow answer to an older search never replaces the newer one", async () => {
  const { page, close } = await open();
  try {
    await page.route("**/api/staff?q=gus*", async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    await page.fill("#search", "gus");
    await page.waitForTimeout(300);
    await page.fill("#search", "maya");
    await page.waitForTimeout(1500);
    const names = await page.locator("#rows tr td:first-child").allTextContents();
    assert.deepEqual(names, ["Maya Patel"]);
  } finally {
    await close();
  }
});

test("on a phone the form fits the screen", async () => {
  const { page, close } = await open({ width: 375, height: 740 });
  try {
    await page.click("#add");
    const m = await page.evaluate(() => {
      const box = (id) => document.getElementById(id).getBoundingClientRect();
      return { scroll: document.documentElement.scrollWidth, view: document.documentElement.clientWidth, save: box("save"), cancel: box("cancel"), email: box("email") };
    });
    assert.ok(m.scroll <= m.view, `the page scrolls sideways: ${m.scroll} > ${m.view}`);
    for (const k of ["save", "cancel", "email"]) assert.ok(m[k].left >= 0 && m[k].right <= m.view, `${k} at ${JSON.stringify(m[k])}`);
  } finally {
    await close();
  }
});
