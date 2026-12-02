const ROLES = ["viewer", "editor", "admin"];
const FIELDS = ["name", "email", "role", "startDate", "hours", "managerId", "active", "notes"];
const $ = (id) => document.getElementById(id);
const state = { q: "", sort: "name", dir: "asc", page: 1, pages: 1, editing: null, people: [] };

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function cell(text) {
  const td = document.createElement("td");
  td.textContent = text;
  return td;
}

let loads = 0;

async function loadTable() {
  const n = ++loads;
  const params = new URLSearchParams({ q: state.q, sort: state.sort, dir: state.dir, page: String(state.page) });
  const { data } = await api("GET", `/api/staff?${params}`);
  // A newer search, sort, or page started while this one waited: its answer is the one to show.
  if (n !== loads) return;
  state.page = data.page;
  state.pages = data.pages;
  const names = new Map(state.people.map((p) => [p.id, p.name]));
  const rows = data.items.map((p) => {
    const tr = document.createElement("tr");
    tr.dataset.id = p.id;
    tr.append(cell(p.name), cell(p.email), cell(p.role), cell(p.startDate), cell(String(p.hours)), cell(names.get(p.managerId) ?? ""), cell(p.active ? "Yes" : "No"));
    const td = document.createElement("td");
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit ${p.name}`);
    edit.addEventListener("click", () => openForm(p.id));
    td.append(edit);
    tr.append(td);
    return tr;
  });
  $("rows").replaceChildren(...rows);
  $("page-info").textContent = `Page ${state.page} of ${state.pages} (${data.total} people)`;
  $("prev").disabled = state.page <= 1;
  $("next").disabled = state.page >= state.pages;
  for (const th of document.querySelectorAll("th")) th.removeAttribute("aria-sort");
  const active = document.querySelector(`th button[data-sort="${state.sort}"]`);
  active?.parentElement.setAttribute("aria-sort", state.dir === "asc" ? "ascending" : "descending");
}

async function loadPeople() {
  state.people = (await api("GET", "/api/people")).data;
}

function clearErrors() {
  for (const f of FIELDS) {
    $(`${f}-error`).textContent = "";
    $(f).removeAttribute("aria-invalid");
  }
  $("form-error").textContent = "";
}

function showErrors(errors) {
  let first = null;
  for (const f of FIELDS) {
    if (!errors[f]) continue;
    $(`${f}-error`).textContent = errors[f];
    $(f).setAttribute("aria-invalid", "true");
    first ??= f;
  }
  if (first) $(first).focus();
}

function fillManagers(selfId) {
  const options = [new Option("No manager", "")];
  for (const p of state.people) if (p.id !== selfId) options.push(new Option(p.name, p.id));
  $("managerId").replaceChildren(...options);
}

function updateCount() {
  $("notes-count").textContent = `${$("notes").value.length} / 500`;
}

let opens = 0;

async function openForm(id) {
  const n = ++opens;
  clearErrors();
  state.editing = id;
  fillManagers(id);
  const p = id
    ? (await api("GET", `/api/staff/${id}`)).data
    : { name: "", email: "", role: "viewer", startDate: new Date().toISOString().slice(0, 10), hours: 40, managerId: null, active: true, notes: "" };
  // The person asked for later wins: an older answer never fills the form.
  if (n !== opens) return;
  $("form-title").textContent = id ? `Edit ${p.name}` : "Add person";
  $("name").value = p.name;
  $("email").value = p.email;
  $("role").value = p.role;
  $("startDate").value = p.startDate;
  $("hours").value = String(p.hours);
  $("managerId").value = p.managerId ?? "";
  $("active").checked = p.active;
  $("notes").value = p.notes;
  updateCount();
  $("panel").hidden = false;
  $("name").focus();
}

function closeForm() {
  $("panel").hidden = true;
  state.editing = null;
}

function readForm() {
  const hours = $("hours").value.trim();
  return {
    name: $("name").value,
    email: $("email").value,
    role: $("role").value,
    startDate: $("startDate").value,
    hours: /^\d+$/.test(hours) ? Number(hours) : hours === "" ? null : Number(hours),
    managerId: $("managerId").value || null,
    active: $("active").checked,
    notes: $("notes").value,
  };
}

async function submit(e) {
  e.preventDefault();
  if ($("save").disabled) return;
  clearErrors();
  $("save").disabled = true;
  try {
    const body = readForm();
    const res = state.editing ? await api("PUT", `/api/staff/${state.editing}`, body) : await api("POST", "/api/staff", body);
    if (res.status === 422) return showErrors(res.data.errors ?? {});
    if (!res.ok) {
      $("form-error").textContent = res.data.error ?? `Saving failed (${res.status}).`;
      return;
    }
    closeForm();
    $("status").textContent = `Saved ${res.data.name}.`;
    await loadPeople();
    await loadTable();
  } finally {
    $("save").disabled = false;
  }
}

async function init() {
  for (const r of ROLES) $("role").append(new Option(r[0].toUpperCase() + r.slice(1), r));
  await loadPeople();
  await loadTable();
  $("staff-form").addEventListener("submit", submit);
  $("cancel").addEventListener("click", closeForm);
  $("add").addEventListener("click", () => openForm(null));
  $("notes").addEventListener("input", updateCount);
  let timer;
  $("search").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.q = $("search").value;
      state.page = 1;
      loadTable();
    }, 150);
  });
  $("prev").addEventListener("click", () => {
    state.page--;
    loadTable();
  });
  $("next").addEventListener("click", () => {
    state.page++;
    loadTable();
  });
  for (const b of document.querySelectorAll("th button[data-sort]")) {
    b.addEventListener("click", () => {
      state.dir = state.sort === b.dataset.sort && state.dir === "asc" ? "desc" : "asc";
      state.sort = b.dataset.sort;
      state.page = 1;
      loadTable();
    });
  }
  document.body.dataset.ready = "true";
}

init();
