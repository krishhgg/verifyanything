import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toCsv } from "./src/csv.js";
import { HttpError, Staff } from "./src/staff.js";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4320);
const DATA_FILE = process.env.DATA_FILE ?? join(here, "data", "staff.json");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

const staff = await new Staff(DATA_FILE).open();

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, "The body is too large.");
    chunks.push(c);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  throw new HttpError(400, "The body must be a JSON object.");
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  if (path === "/api/staff" && req.method === "GET") {
    const q = Object.fromEntries(url.searchParams);
    return send(res, 200, staff.list(q));
  }
  if (path === "/api/staff" && req.method === "POST") return send(res, 201, await staff.create(await readJson(req)));
  if (path === "/api/staff.csv" && req.method === "GET") {
    res.setHeader("content-disposition", 'attachment; filename="staff.csv"');
    return send(res, 200, toCsv(staff.people), "text/csv; charset=utf-8");
  }
  if (path === "/api/people" && req.method === "GET") {
    // Everyone, for the manager list in the form.
    return send(res, 200, [...staff.people].sort((a, b) => a.name.localeCompare(b.name, "en")).map((p) => ({ id: p.id, name: p.name })));
  }
  const m = /^\/api\/staff\/([\w-]+)$/.exec(path);
  if (m && req.method === "GET") return send(res, 200, staff.get(m[1]));
  if (m && req.method === "PUT") return send(res, 200, await staff.update(m[1], await readJson(req)));
  if (path.startsWith("/api/")) return send(res, 404, { error: "Not found." });
  const file = path === "/" ? "index.html" : path.slice(1);
  if (!/^[\w-]+\.(html|js|css)$/.test(file)) return send(res, 404, "Not found", "text/plain");
  try {
    return send(res, 200, await readFile(join(here, "public", file), "utf8"), TYPES[extname(file)]);
  } catch {
    return send(res, 404, "Not found", "text/plain");
  }
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (err instanceof HttpError) return send(res, err.status, err.body);
    console.error(err);
    send(res, 500, { error: "Something went wrong." });
  });
});

server.listen(PORT, "127.0.0.1", () => console.log(`staff-admin on http://127.0.0.1:${server.address().port}`));
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close();
    staff.queue.finally(() => process.exit(0));
  });
}
