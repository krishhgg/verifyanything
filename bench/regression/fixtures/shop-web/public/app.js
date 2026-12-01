import { formatCents, totals } from "./money.js";

const CART_KEY = "cart";
const $ = (sel) => document.querySelector(sel);

let products = [];
let cart = loadCart();

function loadCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(CART_KEY));
    if (saved && Array.isArray(saved.lines)) return saved;
  } catch {}
  return { lines: [], key: null };
}

function saveCart() {
  localStorage.setItem(CART_KEY, JSON.stringify(cart));
}

function priced() {
  return cart.lines
    .map((l) => ({ ...l, product: products.find((p) => p.id === l.id) }))
    .filter((l) => l.product)
    .map((l) => ({ id: l.id, name: l.product.name, priceCents: l.product.priceCents, qty: l.qty }));
}

function setStatus(text) {
  $("#status").textContent = text;
}

function render() {
  $("#products").innerHTML = products
    .map((p) => `<li><span class="name">${p.name}</span><span class="price">${formatCents(p.priceCents)}</span><button class="add" data-id="${p.id}">Add to cart</button></li>`)
    .join("");
  const lines = priced();
  $("#lines").innerHTML = lines
    .map(
      (l) =>
        `<li data-id="${l.id}"><span class="name">${l.name}</span>` +
        `<button class="dec" aria-label="One fewer ${l.name}">−</button><span class="qty">${l.qty}</span>` +
        `<button class="inc" aria-label="One more ${l.name}">+</button><span class="line-total">${formatCents(l.priceCents * l.qty)}</span></li>`,
    )
    .join("");
  $("#empty").hidden = lines.length > 0;
  const t = totals(lines);
  $("#subtotal").textContent = formatCents(t.subtotal);
  $("#tax").textContent = formatCents(t.tax);
  $("#total").textContent = formatCents(t.total);
  $("#checkout").disabled = lines.length === 0;
}

/** Any change to the cart gets a new idempotency key at the next checkout. */
function cartChanged() {
  cart.key = null;
  saveCart();
  render();
}

function addProduct(id) {
  const line = cart.lines.find((l) => l.id === id);
  if (line) line.qty += 1;
  else cart.lines.push({ id, qty: 1 });
  cartChanged();
}

function changeQty(id, delta) {
  const line = cart.lines.find((l) => l.id === id);
  if (!line) return;
  line.qty += delta;
  if (line.qty < 1) cart.lines = cart.lines.filter((l) => l !== line);
  cartChanged();
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function checkout() {
  if (cart.lines.length === 0) return;
  cart.key ??= crypto.randomUUID();
  saveCart();
  setStatus("Paying…");
  let res;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": cart.key },
        body: JSON.stringify({ items: cart.lines }),
      });
    } catch {
      res = undefined;
    }
    if (res && res.status < 500) break;
    if (attempt < 3) await pause(200);
  }
  const body = res ? await res.json().catch(() => ({})) : {};
  if (res && (res.status === 200 || res.status === 201)) {
    setStatus(`Thank you! Order #${body.id} is paid: ${formatCents(body.total)}.`);
    cart = { lines: [], key: null };
    saveCart();
    render();
  } else if (res && res.status === 402) {
    setStatus("Payment declined. Nothing was charged and your cart is still here.");
  } else if (res && res.status < 500) {
    setStatus(`Could not check out: ${body.error ?? res.status}`);
  } else {
    setStatus("Payment did not go through. Try again.");
  }
}

$("#products").addEventListener("click", (e) => {
  if (e.target.matches("button.add")) addProduct(e.target.dataset.id);
});

$("#lines").addEventListener("click", (e) => {
  const id = e.target.closest("li")?.dataset.id;
  if (e.target.matches("button.inc")) changeQty(id, 1);
  if (e.target.matches("button.dec")) changeQty(id, -1);
});

$("#checkout").addEventListener("click", checkout);

products = await (await fetch("/api/products")).json();
render();
