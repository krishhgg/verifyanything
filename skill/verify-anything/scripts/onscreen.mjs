// Can a person see this control and press it? A check for Playwright browser tests.
//
// Copy this file into the repo unchanged, for example to e2e/onscreen.mjs. In a TypeScript repo, copy
// onscreen.d.mts next to it. It works with @playwright/test, playwright, and playwright-core.
//
//   import { expectOnScreen, pressOnScreen } from "./onscreen.mjs";
//
//   const checkout = page.getByRole("button", { name: "Checkout" });
//   await expectOnScreen(checkout);   // throws unless it is on screen at desktop and phone sizes
//   await pressOnScreen(checkout);    // a real mouse click at its centre, with no scroll a person could not do
//
// Why not toBeVisible(), toBeInViewport(), or click()? Playwright scrolls any box to reach an element,
// even a box with overflow: hidden that a person cannot scroll, so all three pass on a button the layout
// clips away. A hit test after scrollIntoViewIfNeeded() passes too, because that call scrolls the
// clipping box. This check first puts every box a person cannot scroll back to its start, then scrolls
// only what a person can scroll (the page, and boxes with overflow: auto or scroll), then asks the
// browser which element is on top at the control's centre and at four points around it.
//
// A hit test cannot see a layer with pointer-events: none, such as a loading veil left on the page: the
// click goes through, but a person sees the veil. So the check also lists what is painted above the
// control at each point, those layers included, and fails when they let through less than half of it.
// It reads background colours and opacity. It cannot read an image, a canvas, a gradient, or a blur, so
// a layer painted only with those counts as hiding nothing.
//
// A control must also be at least 24x24 CSS px, the smallest target WCAG 2.2 sets for something a person
// presses (success criterion 2.5.8, Target Size (Minimum)). A collapsed or scaled-down button fails.
//
// It does not see through iframes: a control inside one is checked within its frame only. A box the page
// itself scrolls by script while it has overflow: hidden, such as a carousel moved by arrow buttons, is
// put back to its start too, so a control past the carousel's first position reads as cut off.

/** The smallest width and height of a control, in CSS px: WCAG 2.2's minimum target size (2.5.8). */
export const MIN_SIZE = 24;

/** Window sizes expectOnScreen checks by default. */
export const VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ width: 1280, height: 800 }),
  phone: Object.freeze({ width: 360, height: 740 }),
});

/**
 * Checks the control at the page's current window size. Returns { ok, problems, reset, centre, viewport }
 * and throws only when the locator does not resolve to one element.
 *
 * Options:
 *   scroll: true (default) lets the check scroll the page and overflow: auto boxes, as a person does.
 *           false resets every scroll position to the start and requires the control on screen as is.
 *   allowDisabled: true accepts a disabled control. By default a disabled control fails.
 *   minSize: the smallest width and height in CSS px (default 24, the WCAG 2.2 minimum target). Lower it
 *           only for a control WCAG exempts, such as a link inside a sentence.
 *
 * @param {import("playwright-core").Locator} locator
 * @param {{ scroll?: boolean, allowDisabled?: boolean, minSize?: number }} [options]
 */
export async function checkOnScreen(locator, { scroll = true, allowDisabled = false, minSize = MIN_SIZE } = {}) {
  return locator.evaluate(inPage, { scroll, allowDisabled, minSize });
}

/**
 * Checks the control at each window size (desktop and phone unless `viewports` says otherwise), puts the
 * window size back, and throws one error that lists every size where a person cannot see or press it.
 * On a page made with viewport: null it throws before it changes anything.
 *
 * @param {import("playwright-core").Locator} locator
 * @param {{ scroll?: boolean, allowDisabled?: boolean, minSize?: number, viewports?: Record<string, { width: number, height: number }> }} [options]
 */
export async function expectOnScreen(locator, { viewports = VIEWPORTS, ...options } = {}) {
  const page = locator.page();
  const original = page.viewportSize();
  // With viewport: null the window decides the size, and nothing could put it back after the check.
  if (!original) throw new Error("expectOnScreen sets the window size, and this page has none (viewport: null). Make the page with a viewport, or call checkOnScreen at the size the window has.");
  const results = [];
  const failed = [];
  try {
    for (const [label, size] of Object.entries(viewports)) {
      await page.setViewportSize(size);
      const result = await checkOnScreen(locator, options);
      results.push({ label, ...result });
      if (!result.ok) failed.push(`- ${label} ${size.width}x${size.height}: ${explain(result)}`);
    }
  } finally {
    await page.setViewportSize(original);
  }
  if (failed.length) throw new Error(`A person cannot see or press ${String(locator)}:\n${failed.join("\n")}\n${ADVICE}`);
  return results;
}

/**
 * Checks the control at the current window size, then clicks it with the mouse at its centre. Unlike
 * locator.click(), it never scrolls a box a person cannot scroll to reach the control.
 *
 * @param {import("playwright-core").Locator} locator
 * @param {{ scroll?: boolean, allowDisabled?: boolean, minSize?: number }} [options]
 */
export async function pressOnScreen(locator, options = {}) {
  const result = await checkOnScreen(locator, options);
  if (!result.ok) throw new Error(`A person cannot press ${String(locator)}: ${explain(result)}\n${ADVICE}`);
  if (!result.topFrame) throw new Error(`pressOnScreen clicks controls in the top page only, and ${String(locator)} is inside an iframe.`);
  await locator.page().mouse.click(result.centre.x, result.centre.y);
  return result;
}

const ADVICE = "This is what a person sees. Fix the page, not the check.";

function explain(result) {
  return [...result.problems, ...result.reset].join(" ");
}

/** Runs in the page. Must not use anything from this module's scope. */
async function inPage(el, { scroll, allowDisabled, minSize }) {
  const nextFrame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
      setTimeout(resolve, 50);
    });
  const css = (node) => getComputedStyle(node);
  const name = (node) => {
    if (!node) return "nothing";
    if (node === document.documentElement) return "the page background";
    let s = node.localName;
    if (node.id) s += `#${node.id}`;
    else if (typeof node.className === "string" && node.className.trim()) s += "." + node.className.trim().split(/\s+/).slice(0, 2).join(".");
    // The text of what covers the control helps find it; the text of a box around the control does not.
    const text = (node.innerText ?? node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text && text.length <= 40 && !node.contains(el)) s += ` "${text}"`;
    return s;
  };
  // The parent a box is laid out in, across shadow roots and slots.
  const up = (node) => node.assignedSlot ?? node.parentElement ?? node.getRootNode().host ?? null;
  // How much of a box shows: opacity and filter: opacity() of it and every box around it.
  const ownOpacity = (s) => {
    let o = Number(s.opacity);
    for (const m of s.filter.matchAll(/opacity\(([\d.]+)(%?)\)/g)) o *= Number(m[1]) / (m[2] ? 100 : 1);
    return o;
  };
  const opacityOf = (node) => {
    let o = 1;
    for (let n = node; n; n = up(n)) o *= ownOpacity(css(n));
    return o;
  };
  // The alpha of a computed colour: rgb(), rgba(), or a colour function with "/ alpha".
  const alpha = (color) => {
    if (!color || color === "transparent") return 0;
    const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
    if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
    const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(color);
    return rgba ? Number(rgba[1]) : 1;
  };
  // The background colour a box paints, and how much it hides of what is under it. Images, gradients,
  // canvas, and text are not read: a picture may be see-through anywhere, so it counts as hiding nothing.
  const paintOf = (s) => (s.display === "none" || s.visibility !== "visible" ? { alpha: 0 } : { alpha: alpha(s.backgroundColor), why: `background ${s.backgroundColor}` });
  const target = () => {
    const rects = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    return rects.sort((a, b) => b.width * b.height - a.width * a.height)[0];
  };
  const centre = () => {
    const r = target();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: NaN, y: NaN };
  };
  const settle = async () => {
    let last = "";
    for (let i = 0; i < 30; i++) {
      const r = target();
      const key = r ? `${r.left},${r.top},${r.width},${r.height}` : "none";
      if (key === last) return;
      last = key;
      await nextFrame();
    }
  };
  const scrollTo = (box, left, top) => (box === window ? window : box).scrollTo({ left, top, behavior: "instant" });
  const offsets = (box) => (box === window ? [window.scrollX, window.scrollY] : [box.scrollLeft, box.scrollTop]);
  // Moves a box's scroll position, and moves it back if the control did not move with it.
  const moveScroll = (box, left, top) => {
    const [oldLeft, oldTop] = offsets(box);
    const before = centre();
    scrollTo(box, left, top);
    const after = centre();
    if (after.x === before.x && after.y === before.y) {
      scrollTo(box, oldLeft, oldTop);
      return false;
    }
    return true;
  };

  const html = document.documentElement;
  const reset = [];
  const result = (problems, at = centre()) => ({
    ok: problems.length === 0,
    problems,
    reset,
    centre: at,
    viewport: { width: html.clientWidth, height: html.clientHeight },
    topFrame: window === window.top,
  });
  const notRendered = () => {
    let hider = el;
    while (hider && css(hider).display !== "none") hider = up(hider);
    if (!hider) return result(["It is not rendered: it has no size."]);
    return result([`It is not rendered: ${hider === el ? "it has" : `${name(hider)}, which holds it, has`} display: none.`]);
  };
  if (!el.isConnected) return result(["It is not in the page."]);
  await settle();
  if (!target()) return notRendered();

  // The window takes its overflow from <html>, or from <body> when <html> leaves overflow visible.
  const body = document.body;
  const htmlStyle = css(html);
  const bodyGivesOverflow = body && htmlStyle.overflowX === "visible" && htmlStyle.overflowY === "visible";
  const viewportStyle = bodyGivesOverflow ? css(body) : htmlStyle;
  // A box a person can scroll with the wheel or a finger. The window scrolls unless it is hidden or clip.
  const personScrolls = (value) => value === "auto" || value === "scroll";
  const windowScrolls = (value) => value !== "hidden" && value !== "clip";

  // Boxes around the control that cut off what overflows them, nearest first.
  const boxes = [];
  for (let node = up(el); node; node = up(node)) {
    if (node === html || (node === body && bodyGivesOverflow)) continue;
    const s = css(node);
    if (s.overflowX !== "visible" || s.overflowY !== "visible") boxes.push({ node, x: s.overflowX, y: s.overflowY });
  }

  // 1. Put back what a person cannot scroll: an earlier scrollIntoView or click may have moved it.
  //    With scroll: false, put back everything, as a fresh page load has it.
  const resetBox = (box, label, x, y, scrolls) => {
    const [left, top] = offsets(box);
    const newLeft = scroll && scrolls(x) ? left : 0;
    const newTop = scroll && scrolls(y) ? top : 0;
    if (newLeft === left && newTop === top) return;
    if (!moveScroll(box, newLeft, newTop)) return;
    const lockedY = !scrolls(y) && top !== 0;
    const lockedX = !scrolls(x) && left !== 0;
    if (!lockedX && !lockedY) return;
    const moved = [lockedY ? `${Math.round(Math.abs(top))} px down` : "", lockedX ? `${Math.round(Math.abs(left))} px across` : ""].filter(Boolean).join(" and ");
    reset.push(`${label} had been scrolled ${moved} by script; a person cannot scroll it (overflow: ${lockedY ? y : x}), so the check put it back.`);
  };
  for (const b of boxes) resetBox(b.node, name(b.node), b.x, b.y, personScrolls);
  resetBox(window, "The page", viewportStyle.overflowX, viewportStyle.overflowY, windowScrolls);

  // 2. Scroll what a person can scroll, nearest box first, then the page, to bring the control to the middle.
  if (scroll) {
    for (const b of boxes) {
      const canX = personScrolls(b.x);
      const canY = personScrolls(b.y);
      if (!canX && !canY) continue;
      const r = b.node.getBoundingClientRect();
      const c = centre();
      const [left, top] = offsets(b.node);
      const dx = canX ? c.x - (r.left + b.node.clientLeft + b.node.clientWidth / 2) : 0;
      const dy = canY ? c.y - (r.top + b.node.clientTop + b.node.clientHeight / 2) : 0;
      if (dx || dy) moveScroll(b.node, left + dx, top + dy);
    }
    const c = centre();
    const canX = windowScrolls(viewportStyle.overflowX);
    const canY = windowScrolls(viewportStyle.overflowY);
    const dx = canX ? c.x - html.clientWidth / 2 : 0;
    const dy = canY ? c.y - html.clientHeight / 2 : 0;
    if (dx || dy) moveScroll(window, window.scrollX + dx, window.scrollY + dy);
  }
  await settle();

  // 3. Can a person see it and press it?
  const width = html.clientWidth;
  const height = html.clientHeight;
  const style = css(el);
  const box = target();
  if (!box) return notRendered();
  if (style.visibility !== "visible") return result([`It is hidden (visibility: ${style.visibility}).`]);
  const problems = [];
  const opacity = opacityOf(el);
  if (opacity < 0.1) problems.push(`It is see-through (opacity ${opacity.toFixed(2)}).`);
  if (!allowDisabled && (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true")) problems.push("It is disabled.");
  if (box.width < minSize || box.height < minSize) {
    const size = (n) => String(Math.round(n * 10) / 10);
    problems.push(
      `It is too small: ${size(box.width)}x${size(box.height)} px, under the ${minSize}x${minSize} px minimum. WCAG 2.2 sets 24x24 CSS px as the smallest target a person can reliably press (2.5.8, Target Size (Minimum)). Lower minSize only for a target WCAG exempts, such as a link inside a sentence.`,
    );
  }

  const at = (fx, fy) => ({ x: box.left + box.width * fx, y: box.top + box.height * fy });
  const root = el.getRootNode();
  const inWindow = (p) => p.x >= 0 && p.y >= 0 && p.x < width && p.y < height;
  const hitAt = (p) => (inWindow(p) ? root.elementFromPoint(p.x, p.y) : undefined);
  // Inside the control in the tree a person sees, which includes light-DOM content slotted into it.
  const lands = (hit) => {
    for (let node = hit; node; node = up(node)) if (node === el) return true;
    return false;
  };
  // Every element painted at each point, top first, with the ones that ignore clicks included: a hit
  // test skips an element with pointer-events: none, though a person still sees it. A constructed style
  // sheet turns pointer events on for the moment of each query and changes nothing in the DOM. Three
  // queries tell apart what is there: everything, elements' own boxes, and ::before and ::after alone,
  // which a query reports as the element they belong to.
  const paintedAt = (points) => {
    const sheet = new CSSStyleSheet();
    const roots = [document];
    for (let i = 0; i < roots.length; i++) for (const n of roots[i].querySelectorAll("*")) if (n.shadowRoot) roots.push(n.shadowRoot);
    // A copy: adoptedStyleSheets is a live array, which would hold the sheet again once it is added.
    const saved = roots.map((r) => [...r.adoptedStyleSheets]);
    const query = (rules) => {
      sheet.replaceSync(rules);
      return points.map((p) => (inWindow(p) ? root.elementsFromPoint(p.x, p.y) : []));
    };
    try {
      for (const r of roots) r.adoptedStyleSheets = [...r.adoptedStyleSheets, sheet];
      const all = query("*, *::before, *::after { pointer-events: auto !important; }");
      const boxes = query("* { pointer-events: auto !important; } *::before, *::after { pointer-events: none !important; }");
      const pseudos = query("* { pointer-events: none !important; } *::before, *::after { pointer-events: auto !important; }");
      return points.map((_, i) => ({ all: all[i], boxes: boxes[i], pseudos: new Set(pseudos[i]) }));
    } finally {
      roots.forEach((r, i) => (r.adoptedStyleSheets = saved[i]));
    }
  };
  const holders = new Set();
  for (let node = up(el); node; node = up(node)) holders.add(node);
  // The boxes whose opacity applies to a node's paint as one group, outermost first. A box that holds
  // the control is left out: its opacity fades the control as much as the layer.
  const groupsOf = (node) => {
    const out = [];
    for (let n = node; n; n = up(n)) if (!holders.has(n) && ownOpacity(css(n)) < 1) out.unshift(n);
    return out;
  };
  // How much of the control a set of layers lets through. The browser paints each opacity group whole and
  // then fades it once, so layers in one group combine first and the group's opacity applies after.
  const through = (layers, depth = 0) => {
    let shows = 1;
    const grouped = new Map();
    for (const l of layers) {
      const g = l.groups[depth];
      if (!g) shows *= 1 - l.alpha;
      else grouped.set(g, [...(grouped.get(g) ?? []), l]);
    }
    for (const [g, ls] of grouped) shows *= 1 - ownOpacity(css(g)) * (1 - through(ls, depth + 1));
    return shows;
  };
  // What is painted over the control at a point, when together it lets through less than half of it.
  const coveredBy = ({ all, boxes, pseudos }) => {
    const below = boxes.findIndex(lands);
    const layers = [];
    for (const node of all) {
      if (lands(node)) break;
      const holds = holders.has(node);
      const groups = groupsOf(node);
      // Its own box counts when the box is at this point above the control; a box that holds the control
      // paints below it.
      const box = boxes.indexOf(node);
      if (!holds && box !== -1 && (below === -1 || box < below)) {
        const p = paintOf(css(node));
        if (p.alpha > 0) layers.push({ ...p, groups, label: name(node) });
      }
      // Its ::before or ::after counts only when one of them is at this point.
      if (pseudos.has(node)) {
        for (const part of ["::before", "::after"]) {
          const ps = getComputedStyle(node, part);
          if (ps.content === "none" || ps.content === "normal") continue;
          const p = paintOf(ps);
          if (p.alpha > 0) layers.push({ ...p, alpha: p.alpha * ownOpacity(ps), groups, label: `${name(node)}${part}` });
        }
      }
    }
    if (!layers.length || through(layers) >= 0.5) return undefined;
    const seen = (l) => l.groups.reduce((a, g) => a * ownOpacity(css(g)), l.alpha);
    return layers.reduce((a, b) => (seen(b) > seen(a) ? b : a));
  };
  const mid = at(0.5, 0.5);
  const hit = hitAt(mid);
  const round = (n) => Math.round(n);
  if (hit === undefined) {
    const how = scroll ? "scrolling the page does not bring it into view" : "the check did not scroll (scroll: false)";
    problems.push(`It is outside the window: its centre is at (${round(mid.x)}, ${round(mid.y)}) in a ${width}x${height} window, and ${how}.`);
  } else if (!lands(hit)) {
    // The nearest box whose visible area leaves out the centre, and the overflow on that side.
    let clipper;
    for (const b of boxes) {
      const r = b.node.getBoundingClientRect();
      const left = r.left + b.node.clientLeft;
      const top = r.top + b.node.clientTop;
      if (b.y !== "visible" && (mid.y < top || mid.y > top + b.node.clientHeight)) clipper = { node: b.node, overflow: b.y };
      else if (b.x !== "visible" && (mid.x < left || mid.x > left + b.node.clientWidth)) clipper = { node: b.node, overflow: b.x };
      if (clipper) break;
    }
    if (style.pointerEvents === "none") problems.push("It ignores clicks (pointer-events: none), so a click at its centre lands on what is behind it.");
    else if (clipper) {
      const why = personScrolls(clipper.overflow) ? "even after scrolling it" : "which a person cannot scroll";
      problems.push(`It is cut off by ${name(clipper.node)} (overflow: ${clipper.overflow}), ${why}.`);
    } else if (hit && hit.contains(el)) problems.push(`A click at its centre lands on ${name(hit)}, which holds it, not on the control.`);
    else problems.push(`It is covered by ${name(hit)}.`);
  } else {
    const around = [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)];
    const [onTop, ...overPoints] = paintedAt([mid, ...around]).map(coveredBy);
    const misses = around.map(hitAt).filter((h) => !lands(h));
    const veiled = overPoints.filter(Boolean);
    const veil = (c) => `${c.label} (${c.why}), which lets clicks through (pointer-events: none) but hides what is under it`;
    if (onTop) problems.push(`It is covered by ${veil(onTop)}.`);
    else if (misses.length) {
      const what = [...new Set(misses.map((h) => (h === undefined ? "the window edge" : name(h))))].join(", ");
      problems.push(`Only part of it shows: ${misses.length} of 4 points around its centre land on ${what}.`);
    } else if (veiled.length) {
      problems.push(`Only part of it shows: ${veiled.length} of 4 points around its centre are under ${veil(veiled[0])}.`);
    }
  }
  return result(problems, mid);
}
