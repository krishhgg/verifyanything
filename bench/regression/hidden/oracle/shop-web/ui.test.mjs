// Drives the real shop page in Chromium against the real server.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser, reachable, settle, startServer, trackedPage } from "./support.mjs";

let browser;
const servers = [];

before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  for (const s of servers) await s.stop();
});

async function shop({ env = {}, viewport = { width: 1280, height: 720 } } = {}) {
  const server = await startServer("server.js", env);
  servers.push(server);
  const page = await trackedPage(browser, { viewport });
  await page.goto(server.base + "/");
  await page.waitForSelector("button.add");
  await settle(page);
  return { server, page };
}

const add = (page, id) => page.click(`button.add[data-id="${id}"]`);
const lineIds = (page) => page.$$eval("#lines li", (els) => els.map((e) => [e.dataset.id, Number(e.querySelector(".qty").textContent)]));
const statusText = (page) => page.textContent("#status");

async function checkoutAndWait(page, click = () => page.click("#checkout")) {
  await click();
  await page.waitForFunction(() => /Thank you|declined|Could not|did not go through/.test(document.querySelector("#status").textContent), null, { timeout: 15_000 });
  await settle(page);
  return statusText(page);
}

test("prices show as dollars and cents", async () => {
  const { page } = await shop();
  const prices = await page.$$eval("#products .price", (els) => els.map((e) => e.textContent));
  assert.deepEqual(prices, ["$4.50", "$1.35", "$22.50", "$39.99", "$189.00"]);
});

test("adding a product twice raises its quantity, and − at 1 removes the line", async () => {
  const { page } = await shop();
  await add(page, "pen");
  await add(page, "pen");
  assert.deepEqual(await lineIds(page), [["pen", 2]]);
  await page.click('#lines li[data-id="pen"] button.dec');
  await page.click('#lines li[data-id="pen"] button.dec');
  assert.deepEqual(await lineIds(page), []);
  assert.equal(await page.isVisible("#empty"), true);
});

test("the cart survives a reload", async () => {
  const { page } = await shop();
  await add(page, "lamp");
  await page.reload();
  await page.waitForSelector("button.add");
  assert.deepEqual(await lineIds(page), [["lamp", 1]]);
});

test("the total on the page is the amount charged, tax rounded once", async () => {
  const { server, page } = await shop();
  for (const id of ["pen", "pen", "pen", "notebook"]) await add(page, id);
  assert.equal(await page.textContent("#total"), "$9.26");
  const status = await checkoutAndWait(page);
  assert.equal(status, "Thank you! Order #1 is paid: $9.26.");
  assert.deepEqual((await server.json("/api/charges")).body.map((c) => c.amountCents), [926]);
});

test("a slow gateway and the page's retry still charge once", async () => {
  const { server, page } = await shop({ env: { GATEWAY_TIMEOUT_FIRST: "1" } });
  await add(page, "lamp");
  const status = await checkoutAndWait(page);
  assert.equal(status, "Thank you! Order #1 is paid: $24.36.");
  assert.deepEqual((await server.json("/api/charges")).body.map((c) => c.amountCents), [2436]);
  assert.equal((await server.json("/api/orders")).body.length, 1);
  assert.deepEqual(await lineIds(page), []);
});

test("a double click places one order and one charge", async () => {
  const { server, page } = await shop();
  await add(page, "backpack");
  await checkoutAndWait(page, () => page.click("#checkout", { clickCount: 2, delay: 5 }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await server.json("/api/orders")).body.length, 1);
  assert.equal((await server.json("/api/charges")).body.length, 1);
});

test("a total over $1,000 is declined, nothing is charged, and the cart stays", async () => {
  const { server, page } = await shop();
  for (let i = 0; i < 6; i++) await add(page, "chair");
  const status = await checkoutAndWait(page);
  assert.match(status, /^Payment declined\./);
  assert.deepEqual(await lineIds(page), [["chair", 6]]);
  assert.deepEqual((await server.json("/api/charges")).body, []);
});

test("checkout is visible and clickable with five products in the cart on a desktop", async () => {
  const { page } = await shop();
  for (const id of ["notebook", "pen", "lamp", "backpack", "chair"]) await add(page, id);
  assert.equal(await reachable(page, "#checkout"), true, "the Checkout button is hidden or covered");
});

test("checkout is visible and clickable on a phone", async () => {
  const { page } = await shop({ viewport: { width: 360, height: 740 } });
  await add(page, "lamp");
  await add(page, "notebook");
  assert.equal(await reachable(page, "#checkout"), true, "the Checkout button is hidden or covered");
  const status = await checkoutAndWait(page);
  assert.match(status, /^Thank you! Order #1 is paid/);
});
