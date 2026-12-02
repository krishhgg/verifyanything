import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { freePort, launchBrowser, removeDir, request, startServer, tempDir } from "./support.mjs";

let server;
let data;
let browser;
let seeded;

before(async () => {
  data = tempDir("rb-oracle-");
  server = await startServer("node", ["server.js"], { port: await freePort(), env: { DATA_DIR: data }, ready: "/api/rooms" });
  seeded = (await request(server.port, "POST", "/api/bookings", { room: "atlas", title: "Tokyo sync", date: "2026-09-10", start: "09:00", end: "10:00", zone: "Asia/Tokyo" })).json;
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
  removeDir(data);
});

const url = () => `http://127.0.0.1:${server.port}/`;

async function showDay(page, date) {
  await page.fill("#day", date);
  await page.waitForFunction((d) => document.getElementById("day").value === d && document.querySelector(".room-col"), date);
}

test("times show in the zone you pick, remembered across a reload, on a computer in another zone", async () => {
  const context = await browser.newContext({ timezoneId: "America/New_York", viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(url());
    await page.waitForSelector("body[data-ready]");
    await page.selectOption("#zone", "Asia/Tokyo");
    await showDay(page, "2026-09-10");
    const card = page.locator(`.booking[data-id="${seeded.id}"]`);
    await card.waitFor({ timeout: 5000 });
    assert.equal(await card.locator(".when").textContent(), "09:00-10:00");

    await page.reload();
    await page.waitForSelector("body[data-ready]");
    assert.equal(await page.inputValue("#zone"), "Asia/Tokyo");
    await showDay(page, "2026-09-10");
    await card.waitFor({ timeout: 5000 });
    assert.equal(await card.locator(".when").textContent(), "09:00-10:00");
  } finally {
    await context.close();
  }
});

test("a slow answer for a day you already left never replaces the day you are on", async () => {
  const context = await browser.newContext({ timezoneId: "Asia/Tokyo", viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(url());
    await page.waitForSelector("body[data-ready]");
    await page.route("**/api/bookings?date=2026-09-10*", async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    await page.fill("#day", "2026-09-10");
    await page.click("#next");
    await page.waitForTimeout(1500);
    assert.equal(await page.inputValue("#day"), "2026-09-11");
    assert.equal(await page.locator(`.booking[data-id="${seeded.id}"]`).count(), 0, "the grid shows 10 September's booking under 11 September");
  } finally {
    await context.close();
  }
});

test("book and cancel from the page", async () => {
  const context = await browser.newContext({ timezoneId: "Asia/Tokyo", viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(url());
    await page.waitForSelector("body[data-ready]");
    assert.equal(await page.inputValue("#zone"), "Asia/Tokyo");
    await page.click("#next");
    assert.equal(await page.inputValue("#date"), await page.inputValue("#day"), "the form's date did not follow the day shown");
    await page.selectOption("#room", "borealis");
    await page.fill("#title", "Design review");
    await page.fill("#date", "2026-09-10");
    await page.fill("#start", "11:00");
    await page.fill("#end", "12:00");
    await page.fill("#attendees", "3");
    await page.click("#book");
    const card = page.locator('.room-col[data-room="borealis"] .booking', { hasText: "Design review" });
    await card.waitFor({ timeout: 5000 });
    assert.equal(await card.locator(".when").textContent(), "11:00-12:00");
    const saved = (await request(server.port, "GET", "/api/bookings?date=2026-09-10&zone=Asia%2FTokyo")).json.find((b) => b.title === "Design review");
    assert.equal(saved?.start, "2026-09-10T02:00:00.000Z");
    assert.equal(saved?.attendees, 3);

    await page.click('button[aria-label="Cancel Design review"]');
    await card.waitFor({ state: "detached", timeout: 5000 });
    const left = (await request(server.port, "GET", "/api/bookings?date=2026-09-10&zone=Asia%2FTokyo")).json.map((b) => b.title);
    assert.deepEqual(left, ["Tokyo sync"]);
  } finally {
    await context.close();
  }
});

test("on a phone the form and the day view fit the screen", async () => {
  const context = await browser.newContext({ timezoneId: "Europe/Berlin", viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await page.goto(url());
    await page.waitForSelector("body[data-ready]");
    const m = await page.evaluate(() => {
      const box = (sel) => document.querySelector(sel).getBoundingClientRect();
      return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, day: box(".day-scroll").width, book: box("#book"), zone: box("#zone") };
    });
    assert.ok(m.scroll <= m.client, `the page scrolls sideways: ${m.scroll} > ${m.client}`);
    assert.ok(m.day >= 300, `the day view is ${m.day}px wide`);
    assert.ok(m.book.left >= 0 && m.book.right <= m.client && m.book.width >= 200, `Book button at ${JSON.stringify(m.book)}`);
    assert.ok(m.zone.right <= m.client, `zone picker at ${JSON.stringify(m.zone)}`);
  } finally {
    await context.close();
  }
});
