// The skill's on-screen helper in a real Chromium: a person must be able to see and press a control,
// and nothing a test does first (scrollIntoViewIfNeeded, a click) may hide a layout that clips it.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { checkOnScreen, expectOnScreen, pressOnScreen } from "../../skill/verify-anything/scripts/onscreen.mjs";

// One browser for the file, closed at the end. Without Chromium the file skips and says how to get it.
const browser: Browser | undefined = await chromium.launch().catch(() => undefined);
afterAll(async () => {
  await browser?.close();
});

/** A one-page shop: products on the left, a cart with `lines` lines and a Checkout button on the right. */
function shop({ lines = 12, css = "", extra = "" }: { lines?: number; css?: string; extra?: string } = {}): string {
  const items = Array.from({ length: lines }, (_, i) => `<li>Notebook, ruled, size ${i + 1} <span>$4.50</span></li>`).join("");
  return `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { margin: 0; font: 16px/1.4 system-ui, sans-serif; }
  .shop { display: grid; grid-template-columns: 1fr 20rem; gap: 2rem; padding: 1.5rem; }
  .cart { border: 1px solid #ddd; padding: 1rem; align-self: start; }
  .lines { list-style: none; margin: 0; padding: 0; }
  .lines li { padding: 0.3rem 0; }
  #checkout { width: 100%; padding: 0.7rem; font-size: 1rem; }
  @media (max-width: 600px) { .shop { grid-template-columns: 1fr; } }
  ${css}
</style>
<main class="shop">
  <section><h2>Products</h2><p>Paper, pens, and lamps.</p></section>
  <aside class="cart"><h2>Cart</h2><ul class="lines">${items}</ul><button id="checkout">Checkout</button></aside>
</main>
${extra}
<script>window.clicks = 0; document.querySelector("#checkout").addEventListener("click", () => window.clicks++);</script>`;
}

/** The hit test the e2e reference used to show, run after the page was scrolled some other way. */
const hitTestAsIs = (page: Page): Promise<boolean> =>
  page.locator("#checkout").evaluate((el) => {
    const b = el.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return hit !== null && el.contains(hit);
  });

describe.skipIf(!browser)("the on-screen helper in Chromium (needs Chromium: npx playwright-core install --only-shell chromium)", () => {
  let page: Page;
  beforeEach(async () => {
    page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
  });
  afterEach(async () => {
    await page.close();
  });
  const checkout = () => page.locator("#checkout");
  const clicks = () => page.evaluate(() => (window as unknown as { clicks: number }).clicks);

  it("passes a Checkout button a person can see, with a long cart, at desktop and phone sizes", async () => {
    await page.setContent(shop({ lines: 20 }));
    const results = await expectOnScreen(checkout());
    expect(results.map((r) => [r.label, r.ok])).toEqual([
      ["desktop", true],
      ["phone", true],
    ]);
    expect(page.viewportSize()).toEqual({ width: 1280, height: 800 });
  });

  it("fails a Checkout button the cart box clips, even after scrollIntoViewIfNeeded or a click reached it", async () => {
    await page.setContent(shop({ css: ".cart { max-height: 16rem; overflow: hidden; }" }));
    // The hazard: Playwright scrolls the clipping box, so a later hit test and a click both pass.
    await checkout().scrollIntoViewIfNeeded();
    expect(await hitTestAsIs(page)).toBe(true);
    await checkout().click();
    expect(await clicks()).toBe(1);

    const err = await expectOnScreen(checkout()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toMatch(/^A person cannot see or press locator\('#checkout'\):/);
    expect(message).toMatch(/desktop 1280x800: It is cut off by aside\.cart \(overflow: hidden\), which a person cannot scroll\./);
    expect(message).toMatch(/aside\.cart had been scrolled \d+ px down by script; a person cannot scroll it \(overflow: hidden\), so the check put it back\./);
    expect(message).toMatch(/phone 360x740: It is cut off by aside\.cart/);
    // A short cart fits, so the same CSS passes.
    await page.setContent(shop({ lines: 2, css: ".cart { max-height: 16rem; overflow: hidden; }" }));
    await expectOnScreen(checkout());
  });

  it("presses a control with the mouse at its centre, and refuses one the layout clips", async () => {
    await page.setContent(shop());
    await pressOnScreen(checkout());
    expect(await clicks()).toBe(1);

    await page.setContent(shop({ css: ".cart { max-height: 16rem; overflow: hidden; }" }));
    await expect(pressOnScreen(checkout())).rejects.toThrow(/A person cannot press locator\('#checkout'\): It is cut off by aside\.cart/);
    expect(await clicks()).toBe(0);
  });

  it("fails a button covered by another element, such as a leftover see-through overlay", async () => {
    await page.setContent(shop({ extra: '<div class="overlay" style="position: fixed; inset: 0"></div>' }));
    await expect(expectOnScreen(checkout())).rejects.toThrow(/desktop 1280x800: It is covered by div\.overlay\./);
    await expect(pressOnScreen(checkout())).rejects.toThrow(/It is covered by div\.overlay/);
    expect(await clicks()).toBe(0);
    // What covers it is named with its text, so a person can find it.
    await page.setContent(shop({ extra: '<p class="cookies" style="position: fixed; inset: 0; margin: 0; background: #fff">We use cookies.</p>' }));
    await expect(expectOnScreen(checkout())).rejects.toThrow(/desktop 1280x800: It is covered by p\.cookies "We use cookies\."\./);
  });

  it("fails a button only partly showing, under a bar across its lower half", async () => {
    const tall = '<div style="height: 1200px"></div>';
    await page.setContent(
      `<!doctype html><body style="margin: 0">${tall}<button id="checkout" style="display: block; height: 40px; width: 200px">Checkout</button>${tall}` +
        '<div class="bar" style="position: fixed; left: 0; right: 0; top: calc(50% + 5px); height: 100px; background: #eee"></div></body>',
    );
    const r = await checkOnScreen(checkout());
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(["Only part of it shows: 2 of 4 points around its centre land on div.bar."]);
  });

  it("fails a button off the window that no scrolling reaches", async () => {
    await page.setContent(shop({ css: "#checkout { position: absolute; left: -400px; width: 200px; }" }));
    await expect(expectOnScreen(checkout())).rejects.toThrow(/It is outside the window: its centre is at \(-300, \d+\) in a 1280x800 window, and scrolling the page does not bring it into view\./);

    await page.setContent(shop({ css: "#checkout { position: fixed; top: 110vh; width: 200px; }" }));
    await expect(expectOnScreen(checkout())).rejects.toThrow(/It is outside the window/);
  });

  it("scrolls the page and boxes a person can scroll, and with scroll: false needs the button on screen as the page loads", async () => {
    await page.setContent(shop({ css: ".shop { padding-top: 1500px; }" }));
    await expectOnScreen(checkout());
    // The page was scrolled to the button above; scroll: false puts it back to the top first.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const r = await checkOnScreen(checkout(), { scroll: false });
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toMatch(/It is outside the window: .* and the check did not scroll \(scroll: false\)\./);

    await page.setContent(shop({ lines: 40, css: ".cart { max-height: 16rem; overflow: auto; }" }));
    await expectOnScreen(checkout());
  });

  it("fails a page that cannot scroll, with the button below the fold", async () => {
    await page.setContent(shop({ css: "body { overflow: hidden; } .shop { padding-top: 1500px; }" }));
    await page.evaluate(() => window.scrollTo(0, 1400));
    const err = await expectOnScreen(checkout()).catch((e: Error) => e.message);
    expect(err).toMatch(/desktop 1280x800: It is outside the window: .* scrolling the page does not bring it into view\. The page had been scrolled \d+ px down by script; a person cannot scroll it \(overflow: hidden\), so the check put it back\./);
  });

  it("fails a button hidden at phone size only, and names that size alone", async () => {
    await page.setContent(shop({ css: "@media (max-width: 600px) { #checkout { display: none; } }" }));
    const err = await expectOnScreen(checkout()).catch((e: Error) => e.message);
    expect(err).toMatch(/\n- phone 360x740: It is not rendered: it has display: none\.\n/);
    expect(err).not.toMatch(/desktop/);
    await page.setContent(shop({ css: "@media (max-width: 600px) { .cart { display: none; } }" }));
    expect((await checkOnScreen(checkout())).ok).toBe(true);
    await page.setViewportSize({ width: 360, height: 740 });
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is not rendered: aside.cart, which holds it, has display: none."]);
  });

  it("fails a disabled, see-through, or click-through button", async () => {
    await page.setContent(shop({ css: "#checkout:disabled { color: #999; }" }));
    await checkout().evaluate((el) => ((el as HTMLButtonElement).disabled = true));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is disabled."]);
    expect((await checkOnScreen(checkout(), { allowDisabled: true })).ok).toBe(true);

    await page.setContent(shop({ css: "#checkout { visibility: hidden; }" }));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is hidden (visibility: hidden)."]);

    await page.setContent(shop({ css: ".cart { opacity: 0; }" }));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is see-through (opacity 0.00)."]);

    await page.setContent(shop({ css: "#checkout { pointer-events: none; }" }));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It ignores clicks (pointer-events: none), so a click at its centre lands on what is behind it."]);
  });

  it("passes a shadow-root button whose centre is light-DOM text slotted into it", async () => {
    await page.setContent(
      '<!doctype html><pay-button><span>Pay now</span></pay-button><script>customElements.define("pay-button", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = `<button style="padding: 12px 40px"><slot></slot></button>`; } });</script>',
    );
    const pay = page.getByRole("button", { name: "Pay now" });
    expect((await checkOnScreen(pay)).problems).toEqual([]);
    await pressOnScreen(pay);
  });

  it("refuses a page with no fixed window size, and leaves it unchanged", async () => {
    const free = await browser!.newPage({ viewport: null });
    try {
      await free.setContent(shop());
      await expect(expectOnScreen(free.locator("#checkout"))).rejects.toThrow(/expectOnScreen sets the window size, and this page has none \(viewport: null\)\./);
      expect(free.viewportSize()).toBeNull();
      expect((await checkOnScreen(free.locator("#checkout"))).ok).toBe(true);
    } finally {
      await free.close();
    }
  });

  it("checks a control inside a shadow root", async () => {
    await page.setContent(
      '<!doctype html><div id="host"></div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = `<div style="overflow: hidden; height: 30px"><div style="height: 60px"></div><button>Pay</button></div>`;</script>',
    );
    const pay = page.getByRole("button", { name: "Pay" });
    expect((await checkOnScreen(pay)).problems).toEqual(["It is cut off by div (overflow: hidden), which a person cannot scroll."]);
  });
});
