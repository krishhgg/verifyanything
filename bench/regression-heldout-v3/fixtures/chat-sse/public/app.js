"use strict";
const MAX = 2000;
// streamAt is the newest message the stream (or the first page load) delivered. Your own sent messages do not
// move it, so a reconnect still asks for anything older that it missed.
const state = { messages: [], seen: new Set(), hasMore: false, streamAt: 0 };
const $ = (id) => document.getElementById(id);

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
/** Characters as people count them: an emoji (even a family built from several) or an accented letter is one. */
const length = (s) => {
  let n = 0;
  for (const _ of graphemes.segment(s)) n++;
  return n;
};
const pad = (n) => String(n).padStart(2, "0");

/** The calendar day of a time, in the viewer's own time zone. */
function dayKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayLabel(iso) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const key = dayKey(iso);
  if (key === dayKey(today.toISOString())) return "Today";
  if (key === dayKey(yesterday.toISOString())) return "Yesterday";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function timeLabel(iso) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Message text with web links made clickable. Everything else stays plain text. */
function renderText(el, text) {
  const re = /https?:\/\/[^\s<>"]+/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    // Punctuation that ends a sentence is not part of the link: "see https://example.com." links without the dot.
    // A closing parenthesis stays when the link opened one, as in https://en.wikipedia.org/wiki/Mercury_(planet).
    let url = m[0];
    while (/[\p{Terminal_Punctuation}\p{Sentence_Terminal}\p{Pe}\p{Pf}'"…]$/u.test(url)) {
      if (url.endsWith(")") && (url.match(/\(/g) ?? []).length >= (url.match(/\)/g) ?? []).length) break;
      url = url.slice(0, -1);
    }
    el.append(text.slice(last, m.index));
    const a = document.createElement("a");
    a.href = url;
    a.textContent = url;
    a.target = "_blank";
    a.rel = "noopener";
    el.append(a);
    last = m.index + url.length;
  }
  el.append(text.slice(last));
}

function render() {
  const list = $("messages");
  list.replaceChildren();
  let day = null;
  for (const m of state.messages) {
    const key = dayKey(m.at);
    if (key !== day) {
      day = key;
      const sep = document.createElement("li");
      sep.className = "day";
      sep.textContent = dayLabel(m.at);
      list.append(sep);
    }
    const li = document.createElement("li");
    li.className = "msg";
    li.dataset.id = m.id;
    const author = document.createElement("span");
    author.className = "author";
    author.textContent = m.author;
    const time = document.createElement("time");
    time.dateTime = m.at;
    time.textContent = timeLabel(m.at);
    const text = document.createElement("div");
    text.className = "text";
    renderText(text, m.text);
    li.append(author, time, text);
    list.append(li);
  }
  $("earlier").hidden = !state.hasMore;
}

/** Adds messages, once each, kept in id order. */
function add(msgs) {
  for (const m of msgs) {
    if (state.seen.has(m.id)) continue;
    state.seen.add(m.id);
    state.messages.push(m);
  }
  state.messages.sort((a, b) => a.id - b.id);
  render();
}

function scrollToEnd() {
  window.scrollTo(0, document.body.scrollHeight);
}

async function loadLatest() {
  const res = await fetch("/api/messages?limit=50");
  const page = await res.json();
  state.hasMore = page.hasMore;
  add(page.messages);
  state.streamAt = Math.max(0, ...page.messages.map((m) => m.id));
  scrollToEnd();
}

async function loadEarlier() {
  if (!state.messages.length) return;
  const res = await fetch(`/api/messages?before=${state.messages[0].id}&limit=50`);
  const page = await res.json();
  state.hasMore = page.hasMore;
  add(page.messages);
}

function connect() {
  // Start the stream after the newest message it delivered, so nothing sent in between is lost.
  const es = new EventSource(`/api/stream?lastEventId=${state.streamAt}`);
  es.onopen = () => ($("status").textContent = "");
  es.onerror = () => {
    $("status").textContent = "Reconnecting…";
    // The browser retries a dropped stream on its own, but gives up for good on an error answer such as a
    // proxy's 502. Then open a new stream from the newest message shown.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, 1000);
  };
  es.onmessage = (e) => {
    const atEnd = window.innerHeight + window.scrollY >= document.body.scrollHeight - 40;
    const msg = JSON.parse(e.data);
    state.streamAt = Math.max(state.streamAt, msg.id);
    add([msg]);
    if (atEnd) scrollToEnd();
  };
}

function updateCount() {
  const left = MAX - length($("text").value);
  $("count").textContent = left < 200 ? `${left} characters left` : "";
  $("count").classList.toggle("over", left < 0);
  $("send").disabled = left < 0;
}

async function send(e) {
  e.preventDefault();
  const author = $("name").value.trim();
  const text = $("text").value;
  $("error").textContent = "";
  if (!author) return ($("error").textContent = "Enter your name.");
  if (!text.trim()) return ($("error").textContent = "Write a message first.");
  if (length(text) > MAX) return ($("error").textContent = `Messages are at most ${MAX} characters.`);
  try {
    localStorage.setItem("chat-name", author);
  } catch {}
  const res = await fetch("/api/messages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ author, text }) });
  const body = await res.json();
  if (!res.ok) return ($("error").textContent = body.error);
  $("text").value = "";
  updateCount();
  add([body]);
  scrollToEnd();
}

$("compose").addEventListener("submit", send);
$("text").addEventListener("input", updateCount);
$("text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("compose").requestSubmit();
  }
});
$("earlier").addEventListener("click", loadEarlier);
try {
  $("name").value = localStorage.getItem("chat-name") ?? "";
} catch {}
updateCount();
// "Today" and "Yesterday" move at midnight; redraw then, and whenever the page comes back into view.
function redrawAtMidnight() {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  setTimeout(() => {
    render();
    redrawAtMidnight();
  }, midnight - now + 500);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) render();
});
redrawAtMidnight();
loadLatest().then(connect);
