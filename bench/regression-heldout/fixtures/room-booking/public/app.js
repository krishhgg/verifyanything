const ZONES = ["UTC", "Europe/London", "Europe/Berlin", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney", "America/New_York", "America/Chicago", "America/Los_Angeles"];
const ZONE_KEY = "rb.zone";
const HOUR_PX = 40;

const $ = (id) => document.getElementById(id);
const state = { zone: "UTC", day: "", rooms: [] };

function readZone() {
  try {
    const saved = localStorage.getItem(ZONE_KEY);
    if (saved && ZONES.includes(saved)) return saved;
  } catch {}
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function saveZone(zone) {
  try {
    localStorage.setItem(ZONE_KEY, zone);
  } catch {}
}

/** Local date ("2026-03-04"), hour, and minute of an instant in the chosen zone. */
function partsIn(value) {
  const p = {};
  const f = new Intl.DateTimeFormat("en-US", { timeZone: state.zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  for (const x of f.formatToParts(new Date(value))) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
}

/** "09:30" in the chosen zone. */
function fmtTime(iso) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: state.zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

/** Minutes from the start of the shown day, clamped to the day. */
function minutesIntoDay(iso) {
  const p = partsIn(iso);
  if (p.date < state.day) return 0;
  if (p.date > state.day) return 24 * 60;
  return p.hour * 60 + p.minute;
}

function shiftDay(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data;
}

let renders = 0;

async function render() {
  const n = ++renders;
  $("day").value = state.day;
  const list = await api("GET", `/api/bookings?date=${state.day}&zone=${encodeURIComponent(state.zone)}`);
  // A newer render started while this one waited: its answer is the one to show.
  if (n !== renders) return;
  const grid = $("grid");
  grid.replaceChildren();
  const hours = document.createElement("div");
  hours.className = "hours";
  hours.style.paddingTop = "26px";
  for (let h = 0; h < 24; h++) {
    const el = document.createElement("div");
    el.className = "hour";
    el.textContent = `${String(h).padStart(2, "0")}:00`;
    hours.append(el);
  }
  grid.append(hours);
  for (const room of state.rooms) {
    const col = document.createElement("div");
    col.className = "room-col";
    col.dataset.room = room.id;
    col.style.height = `${24 * HOUR_PX + 26}px`;
    const head = document.createElement("h3");
    head.textContent = `${room.name} (${room.capacity})`;
    col.append(head);
    for (const b of list.filter((x) => x.room === room.id)) {
      const top = minutesIntoDay(b.start);
      const bottom = minutesIntoDay(b.end);
      const card = document.createElement("div");
      card.className = "booking";
      card.dataset.id = b.id;
      card.style.top = `${26 + (top / 60) * HOUR_PX}px`;
      card.style.height = `${Math.max(18, ((bottom - top) / 60) * HOUR_PX - 2)}px`;
      const label = document.createElement("span");
      label.className = "when";
      label.textContent = `${fmtTime(b.start)}-${fmtTime(b.end)}`;
      const title = document.createElement("strong");
      title.textContent = ` ${b.title}`;
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      cancel.setAttribute("aria-label", `Cancel ${b.title}`);
      cancel.addEventListener("click", async () => {
        await api("DELETE", `/api/bookings/${b.id}`);
        await render();
      });
      card.append(label, title, cancel);
      col.append(card);
    }
    grid.append(col);
  }
}

async function init() {
  state.rooms = await api("GET", "/api/rooms");
  state.zone = readZone();
  const zones = ZONES.includes(state.zone) ? ZONES : [state.zone, ...ZONES];
  for (const z of zones) $("zone").append(new Option(z.replace(/_/g, " "), z));
  $("zone").value = state.zone;
  for (const r of state.rooms) $("room").append(new Option(`${r.name} (seats ${r.capacity})`, r.id));
  state.day = partsIn(Date.now()).date;
  $("date").value = state.day;

  $("zone").addEventListener("change", async () => {
    state.zone = $("zone").value;
    saveZone(state.zone);
    await render();
  });
  $("day").addEventListener("change", async () => {
    if (!$("day").value) return;
    state.day = $("day").value;
    $("date").value = state.day;
    await render();
  });
  $("prev").addEventListener("click", async () => {
    state.day = shiftDay(state.day, -1);
    $("date").value = state.day;
    await render();
  });
  $("next").addEventListener("click", async () => {
    state.day = shiftDay(state.day, 1);
    $("date").value = state.day;
    await render();
  });
  $("book-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("form-error").textContent = "";
    $("book").disabled = true;
    try {
      await api("POST", "/api/bookings", {
        room: $("room").value,
        title: $("title").value,
        date: $("date").value,
        start: $("start").value,
        end: $("end").value,
        attendees: Number($("attendees").value),
        zone: state.zone,
      });
      $("title").value = "";
      state.day = $("date").value;
      await render();
    } catch (err) {
      $("form-error").textContent = err.message;
    } finally {
      $("book").disabled = false;
    }
  });
  await render();
  document.body.dataset.ready = "true";
}

init().catch((err) => {
  $("form-error").textContent = err.message;
});
