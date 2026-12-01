let tasks = [];
let filter = "all";

const list = document.querySelector("#list");
const count = document.querySelector("#count");
const footer = document.querySelector("footer");

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method ?? "GET",
    headers: { "content-type": "application/json" },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 204) return null;
  return res.json();
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);

function visibleTasks() {
  if (filter === "active") return tasks.filter((t) => !t.done);
  if (filter === "completed") return tasks.filter((t) => t.done);
  return tasks;
}

function render() {
  const visible = visibleTasks();
  list.innerHTML = visible
    .map(
      (t) =>
        `<li data-id="${t.id}" class="${t.done ? "done" : ""}">` +
        `<input type="checkbox" ${t.done ? "checked" : ""} /> <span>${escapeHtml(t.title)}</span> <button class="delete">x</button></li>`,
    )
    .join("");
  const left = tasks.filter((t) => !t.done).length;
  count.textContent = `${left} ${left === 1 ? "item" : "items"} left`;
  footer.classList.toggle("has-done", tasks.some((t) => t.done));
  for (const b of document.querySelectorAll("nav button")) b.classList.toggle("selected", b.dataset.filter === filter);
}

async function toggle(id) {
  const task = tasks.find((t) => t.id === id);
  task.done = !task.done;
  render();
  await api(`/api/tasks/${id}`, { method: "PATCH", body: { done: task.done } });
}

document.querySelector("#new-task").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.querySelector("#title");
  const created = await api("/api/tasks", { method: "POST", body: { title: input.value } });
  if (created && !created.error) tasks.push(created);
  input.value = "";
  render();
});

list.addEventListener("click", async (e) => {
  const li = e.target.closest("li");
  if (!li) return;
  const id = Number(li.dataset.id);
  if (e.target.matches("input[type=checkbox]")) await toggle(id);
  if (e.target.matches("button.delete")) {
    await api(`/api/tasks/${id}`, { method: "DELETE" });
    tasks = tasks.filter((t) => t.id !== id);
    render();
  }
});

document.querySelector("nav").addEventListener("click", (e) => {
  if (!e.target.dataset.filter) return;
  filter = e.target.dataset.filter;
  render();
});

document.querySelector("#clear").addEventListener("click", async () => {
  tasks = await api("/api/tasks?done=true", { method: "DELETE" });
  render();
});

tasks = await api("/api/tasks");
render();
