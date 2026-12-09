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

  it("fails a button too small to see or aim at: 1x1 px, or scaled to 2%, whatever is around it", async () => {
    await page.setContent(shop({ css: "#checkout { width: 1px; height: 1px; padding: 0; border: 0; overflow: hidden; }" }));
    const err = await expectOnScreen(checkout()).catch((e: Error) => e.message);
    expect(err).toMatch(/desktop 1280x800: It is too small to see or aim at: 1x1 px\. Under 8 px on a side, a person can hardly see it, let alone press it, so no exception for spacing or browser styling applies\./);
    expect(err).toMatch(/phone 360x740: It is too small to see or aim at: 1x1 px/);
    expect(err).not.toMatch(/WCAG/);

    await page.setContent(shop({ css: "#checkout { transform: scale(0.02); }" }));
    const scaled = await checkOnScreen(checkout());
    expect(scaled.ok).toBe(false);
    expect(scaled.problems.join(" ")).toMatch(/^It is too small to see or aim at: [\d.]+x[\d.]+ px\./);
    await expect(pressOnScreen(checkout())).rejects.toThrow(/It is too small/);
    expect(await clicks()).toBe(0);
  });

  // WCAG 2.2's 2.5.8 sets 24x24 CSS px, except for a target in a sentence, one the browser sizes and the
  // author has not changed, and one with room around it: a 24 px circle on its centre meets no other target.
  it("passes browser-default controls the author has not resized, alone or close together", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => `<label><input type="checkbox" id="c${i}"> Option ${i + 1}</label><br>`).join("");
    await page.setContent(
      `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><p><label><input type="checkbox" id="agree"> I agree</label></p><p><button id="checkout">Checkout</button> <button id="back">Back</button></p><select id="size"><option>Small</option></select><fieldset>${rows}</fieldset>`,
    );
    for (const id of ["agree", "checkout", "back", "size", "c0", "c2", "c4"]) {
      const r = await checkOnScreen(page.locator(`#${id}`));
      expect(r.problems, id).toEqual([]);
    }
    await expectOnScreen(page.locator("#checkout"));
    await pressOnScreen(page.locator("#agree"));
    expect(await page.locator("#agree").isChecked()).toBe(true);
  });

  it("passes a link inside a sentence, though the line below holds another link", async () => {
    await page.setContent('<!doctype html><p style="font: 14px/1.2 sans-serif">Read the <a id="terms" href="#">terms</a> first.<br><a id="privacy" href="#">Privacy and cookie notes</a> come next.</p>');
    expect((await checkOnScreen(page.locator("#terms"))).problems).toEqual([]);
    // The same link on a line of its own is not in a sentence, and the link below is too close.
    await page.setContent('<!doctype html><p style="font: 14px/1.2 sans-serif"><a id="terms" href="#">Read the terms first</a><br><a id="privacy" href="#">Privacy and cookie notes</a></p>');
    expect((await checkOnScreen(page.locator("#terms"))).problems.join(" ")).toMatch(/^It is too small: [\d.]+x[\d.]+ px, and a#privacy "Privacy and cookie notes" is \d+ px from its centre\./);
  });

  it("passes a small styled target with room around it, and fails small targets packed together, naming the nearest", async () => {
    const icons = (gap: number) =>
      `<!doctype html><style>.icon { width: 16px; height: 16px; padding: 0; border: 0; background: #333; margin: 0; } .row { display: flex; gap: ${gap}px; padding: 40px; }</style><div class="row"><button class="icon" id="a" aria-label="Bold"></button><button class="icon" id="b" aria-label="Italic"></button></div>`;
    await page.setContent('<!doctype html><style>.icon { width: 16px; height: 16px; padding: 0; border: 0; background: #333; }</style><p style="padding: 40px"><button class="icon" id="a" aria-label="Close"></button></p>');
    expect((await checkOnScreen(page.locator("#a"))).problems).toEqual([]);
    await page.setContent(icons(8));
    expect((await checkOnScreen(page.locator("#a"))).problems).toEqual([]);
    await page.setContent(icons(2));
    const r = await checkOnScreen(page.locator("#a"));
    expect(r.problems).toEqual([
      "It is too small: 16x16 px, and button#b is 10 px from its centre. WCAG 2.2 (2.5.8, Target Size (Minimum)) sets 24x24 CSS px, or a 24 px circle on the target's centre that meets no other target. Make it at least 24x24 px, or move what is near it.",
    ]);
    // 6 px apart, neither touches the other's circle, but the two circles overlap.
    await page.setContent(icons(6));
    expect((await checkOnScreen(page.locator("#a"))).problems.join(" ")).toMatch(/^It is too small: 16x16 px, and button#b, also under 24x24 px, has its centre 22 px from its centre\./);
    await expect(pressOnScreen(page.locator("#a"))).rejects.toThrow(/It is too small: 16x16 px, and button#b/);
  });

  // From review: what the size exceptions must not cover.
  it("keeps the size rule for links in a nav with a heading, a button in a clickable card, image inputs, and a button beside an editor", async () => {
    const small = "width: 16px; height: 16px; padding: 0; border: 0; margin: 0; background: #333;";
    await page.setContent(`<!doctype html><nav style="font: 14px/1.2 sans-serif"><h2>Shop</h2><a id="one" href="#">One</a><br><a id="two" href="#">Two</a></nav>`);
    expect((await checkOnScreen(page.locator("#one"))).problems.join(" ")).toMatch(/^It is too small: .* and a#two "Two" is \d+ px from its centre\./);
    await page.setContent(`<!doctype html><div class="card" role="button" tabindex="0" style="width: 200px; height: 100px; padding: 20px; background: #eee">Open details <button id="x" aria-label="Remove" style="${small}"></button></div>`);
    expect((await checkOnScreen(page.locator("#x"))).problems.join(" ")).toMatch(/^It is too small: 16x16 px, and div\.card, which holds it, is a target of its own\./);
    const png = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    await page.setContent(`<!doctype html><p style="display: flex; gap: 2px"><input type="image" id="i1" width="16" height="16" alt="Bold" src="${png}"><input type="image" id="i2" width="16" height="16" alt="Italic" src="${png}"></p>`);
    expect((await checkOnScreen(page.locator("#i1"))).problems.join(" ")).toMatch(/^It is too small: 16x16 px, and input#i2 is \d+ px from its centre\./);
    await page.setContent(`<!doctype html><div style="display: flex; gap: 2px; padding: 40px"><div contenteditable="true" id="editor" style="width: 200px; height: 100px; border: 1px solid #999"></div><button id="b" aria-label="Bold" style="${small}"></button></div>`);
    expect((await checkOnScreen(page.locator("#b"))).problems.join(" ")).toMatch(/^It is too small: 16x16 px, and div#editor is \d+ px from its centre\./);
  });

  it("counts custom-role targets and neighbours inside a scaled box, and skips inert ones", async () => {
    const small = "width: 16px; height: 16px; padding: 0; border: 0; margin: 0; background: #333;";
    await page.setContent(`<!doctype html><div style="display: flex; gap: 2px; padding: 40px"><div role="treeitem" tabindex="-1" id="ti" style="width: 100px; height: 20px">Item</div><button id="b" aria-label="Pin" style="${small}"></button></div>`);
    expect((await checkOnScreen(page.locator("#b"))).problems.join(" ")).toMatch(/^It is too small: 16x16 px, and div#ti "Item" is \d+ px from its centre\./);
    // A 100 px box scaled 2x shows to x=200, so its last 16 px button sits at x=168-200 on screen.
    await page.setContent(
      `<!doctype html><body style="margin: 0"><div style="position: absolute; left: 0; top: 40px; width: 100px; height: 20px; overflow: hidden; transform: scale(2); transform-origin: top left"><button id="n" aria-label="Next" style="position: absolute; left: 84px; top: 0; ${small}"></button></div><button id="s" aria-label="Stop" style="position: absolute; left: 202px; top: 52px; ${small}"></button></body>`,
    );
    expect((await checkOnScreen(page.locator("#s"))).problems.join(" ")).toMatch(/^It is too small: 16x16 px, and button#n is \d+ px from its centre\./);
    await page.setContent(`<!doctype html><div style="display: flex; gap: 2px; padding: 40px"><div inert><button aria-label="Behind" style="${small}"></button></div><button id="c" aria-label="Close" style="${small}"></button></div>`);
    expect((await checkOnScreen(page.locator("#c"))).problems).toEqual([]);
    await page.setContent(
      `<!doctype html><body style="margin: 0"><button aria-label="Behind" style="position: absolute; left: 100px; top: 100px; ${small}"></button><dialog id="d" style="position: absolute; left: 0; top: 0; margin: 0; padding: 0; border: 0; inset: auto; left: 118px; top: 100px"><button id="x" aria-label="Close" style="${small}"></button></dialog><script>document.querySelector("#d").showModal()</script></body>`,
    );
    expect((await checkOnScreen(page.locator("#x"))).problems).toEqual([]);
  });

  it("does not count a control clipped out of sight as too close", async () => {
    const small = "width: 16px; height: 16px; padding: 0; border: 0; margin: 0; background: #333;";
    await page.setContent(
      `<!doctype html><div style="position: relative; height: 100px"><div style="position: absolute; left: 0; top: 0; width: 40px; height: 40px; overflow: hidden"><button aria-label="Next" style="position: absolute; left: 44px; top: 12px; ${small}"></button></div><button id="a" aria-label="Close" style="position: absolute; left: 62px; top: 12px; ${small}"></button></div>`,
    );
    expect((await checkOnScreen(page.locator("#a"))).problems).toEqual([]);
  });

  // A sticky cart beside a long product list moves less than the page scrolls. A person scrolls down to
  // the end of the list and the cart's Checkout comes into view.
  it("passes a Checkout in a sticky cart that comes into view as a person scrolls the page, from any starting scroll", async () => {
    const li = (n: number, h: number) => Array.from({ length: n }, (_, i) => `<li style="height:${h}px">Item ${i + 1}</li>`).join("");
    const sticky = (box = "") =>
      `<!doctype html><style>body{margin:0}.shop{display:grid;grid-template-columns:1fr 320px;padding:16px}aside{position:sticky;top:0;align-self:start}#checkout{width:100%;padding:12px;font-size:16px}${box}</style><div class="scroller"><div class="shop"><ul>${li(60, 50)}</ul><aside><h2>Cart</h2><ul>${li(22, 40)}</ul><button id="checkout">Checkout</button></aside></div></div><script>window.clicks = 0; document.querySelector("#checkout").addEventListener("click", () => window.clicks++);</script>`;
    await page.setContent(sticky());
    expect((await checkOnScreen(checkout())).problems).toEqual([]);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectOnScreen(checkout());
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect((await checkOnScreen(checkout())).problems).toEqual([]);
    await page.evaluate(() => window.scrollTo(0, 0));
    await pressOnScreen(checkout());
    expect(await clicks()).toBe(1);

    // The same cart inside a box a person scrolls.
    await page.setContent(sticky(".scroller{height:100vh;overflow:auto}"));
    expect((await checkOnScreen(checkout())).problems).toEqual([]);
    // Inside a box a person cannot scroll, it stays out of reach.
    await page.setContent(sticky(".scroller{height:100vh;overflow:hidden}"));
    expect((await checkOnScreen(checkout())).problems.join(" ")).toMatch(/It is cut off by div\.scroller \(overflow: hidden\), which a person cannot scroll\.|It is outside the window/);
  });

  it("fails a button under an opaque layer that lets clicks through, as a person sees the layer and not the button", async () => {
    // A loading veil that was never removed: a hit test skips it, because it ignores pointer events.
    await page.setContent(shop({ extra: '<div class="veil" style="position: fixed; inset: 0; background: #fff; pointer-events: none"></div>' }));
    const err = await expectOnScreen(checkout()).catch((e: Error) => e.message);
    expect(err).toMatch(/desktop 1280x800: It is covered by div\.veil \(background rgb\(255, 255, 255\)\), which lets clicks through \(pointer-events: none\) but hides what is under it\./);
    expect(err).toMatch(/phone 360x740: It is covered by div\.veil/);
    await expect(pressOnScreen(checkout())).rejects.toThrow(/It is covered by div\.veil/);
    expect(await clicks()).toBe(0);

    // The same veil as a ::after of the cart that holds the button.
    await page.setContent(shop({ css: '.cart { position: relative; } .cart::after { content: ""; position: absolute; inset: 0; background: #fff; pointer-events: none; }' }));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is covered by aside.cart::after (background rgb(255, 255, 255)), which lets clicks through (pointer-events: none) but hides what is under it."]);

    // A veil over the lower half only.
    await page.setContent(
      '<!doctype html><body style="margin: 0"><button id="checkout" style="position: absolute; top: 100px; left: 100px; width: 200px; height: 40px">Checkout</button>' +
        '<div class="fade" style="position: absolute; top: 125px; left: 0; right: 0; height: 100px; background: rgba(255, 255, 255, 0.95); pointer-events: none"></div></body>',
    );
    expect((await checkOnScreen(checkout())).problems).toEqual([
      "Only part of it shows: 2 of 4 points around its centre are under div.fade (background rgba(255, 255, 255, 0.95)), which lets clicks through (pointer-events: none) but hides what is under it.",
    ]);
  });

  it("passes a button under layers that let clicks through and show it: a toast container, a light tint, an image-free overlay", async () => {
    await page.setContent(
      shop({
        extra:
          '<div class="toasts" style="position: fixed; inset: 0; pointer-events: none"><div style="position: absolute; top: 8px; right: 8px; background: #333; color: #fff">Saved</div></div>' +
          '<div class="tint" style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.3); pointer-events: none"></div>',
      }),
    );
    await expectOnScreen(checkout());
    await pressOnScreen(checkout());
    expect(await clicks()).toBe(1);
    // The check leaves the page's style sheets as they were, so a later hit test still skips those layers.
    expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    expect(await page.evaluate(() => document.elementFromPoint(640, 400)?.className)).not.toBe("tint");
    // A layer that is opaque but faded out with opacity shows the button too.
    await page.setContent(shop({ extra: '<div class="gone" style="position: fixed; inset: 0; background: #fff; opacity: 0; pointer-events: none"></div>' }));
    await expectOnScreen(checkout());
    // A see-through container whose opaque ::after is a badge in a corner, away from the button.
    await page.setContent(shop({ css: '.layer { position: fixed; inset: 0; pointer-events: none; } .layer::after { content: "3"; position: absolute; top: 0; left: 0; width: 20px; height: 20px; background: red; }', extra: '<div class="layer"></div>' }));
    await expectOnScreen(checkout());
    // An image is not read, since it may be see-through anywhere.
    const corner = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    await page.setContent(shop({ extra: `<div class="art" style="position: fixed; inset: 0; background: url('${corner}') no-repeat top left; pointer-events: none"></div>` }));
    await expectOnScreen(checkout());
  });

  it("fades a layer and the layers inside it as one group, as the browser paints them", async () => {
    // At opacity 0.4, a white layer with a white child lets 60% through: the browser paints the two
    // whole, then fades them once.
    const veil = (opacity: number) =>
      shop({ extra: `<div class="veil" style="position: fixed; inset: 0; background: #fff; opacity: ${opacity}; pointer-events: none"><div class="inner" style="position: absolute; inset: 0; background: #fff"></div></div>` });
    await page.setContent(veil(0.4));
    await expectOnScreen(checkout());
    await page.setContent(veil(0.6));
    expect((await checkOnScreen(checkout())).problems.join(" ")).toMatch(/^It is covered by div\.(veil|inner) \(background rgb\(255, 255, 255\)\)/);
  });

  it("fails a button made invisible with filter: opacity(0)", async () => {
    await page.setContent(shop({ css: "#checkout { filter: opacity(0); }" }));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is see-through (opacity 0.00)."]);
    await page.setContent(shop({ css: ".cart { filter: opacity(5%) blur(1px); }" }));
    expect((await checkOnScreen(checkout())).problems).toEqual(["It is see-through (opacity 0.05)."]);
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
      '<!doctype html><div id="host"></div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = `<div style="overflow: hidden; height: 30px"><div style="height: 60px"></div><button style="padding: 8px 16px">Pay</button></div>`;</script>',
    );
    const pay = page.getByRole("button", { name: "Pay" });
    expect((await checkOnScreen(pay)).problems).toEqual(["It is cut off by div (overflow: hidden), which a person cannot scroll."]);
  });
});
