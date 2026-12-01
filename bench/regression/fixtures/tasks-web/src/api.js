async function readBody(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function handleApi(store, req, res) {
  const url = new URL(req.url, "http://localhost");
  const idMatch = /^\/api\/tasks\/(\d+)$/.exec(url.pathname);

  if (url.pathname === "/api/tasks" && req.method === "GET") return send(res, 200, store.list());

  if (url.pathname === "/api/tasks" && req.method === "POST") {
    const { title } = await readBody(req);
    const trimmed = typeof title === "string" ? title.trim() : "";
    if (trimmed.length === 0) return send(res, 400, { error: "title is required" });
    return send(res, 201, store.add(trimmed));
  }

  if (url.pathname === "/api/tasks" && req.method === "DELETE" && url.searchParams.get("done") === "true") {
    return send(res, 200, store.clearCompleted());
  }

  if (idMatch && req.method === "PATCH") {
    const { done } = await readBody(req);
    if (typeof done !== "boolean") return send(res, 400, { error: "done must be true or false" });
    const task = store.setDone(Number(idMatch[1]), done);
    return task ? send(res, 200, task) : send(res, 404, { error: "no such task" });
  }

  if (idMatch && req.method === "DELETE") {
    return store.remove(Number(idMatch[1])) ? send(res, 204, {}) : send(res, 404, { error: "no such task" });
  }

  return send(res, 404, { error: "not found" });
}
