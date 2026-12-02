import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BookingError, Bookings } from "./src/bookings.js";
import { DATA_DIR, PORT, ROOMS } from "./src/config.js";
import { toIcs } from "./src/ics.js";
import { Store } from "./src/store.js";

const here = dirname(fileURLToPath(import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

const bookings = await new Bookings(new Store(DATA_DIR)).open();

const view = (b) => ({ id: b.id, room: b.room, title: b.title, attendees: b.attendees, start: b.start, end: b.end });

function send(res, status, body, type = "application/json; charset=utf-8") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(text);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new BookingError(413, "Request body too large.");
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BookingError(400, "The body must be JSON.");
  }
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  if (path === "/api/rooms" && req.method === "GET") return send(res, 200, ROOMS);
  if (path === "/api/bookings" && req.method === "GET") return send(res, 200, bookings.list(url.searchParams.get("date"), url.searchParams.get("zone")).map(view));
  if (path === "/api/bookings" && req.method === "POST") return send(res, 201, view(await bookings.create(await readJson(req))));
  let m = /^\/api\/bookings\/([\w-]+)$/.exec(path);
  if (m && req.method === "DELETE") {
    await bookings.cancel(m[1]);
    res.writeHead(204).end();
    return;
  }
  m = /^\/api\/bookings\/([\w-]+)\.ics$/.exec(path);
  if (m && req.method === "GET") {
    const b = bookings.get(m[1]);
    return send(res, 200, toIcs(b, ROOMS.find((r) => r.id === b.room).name), "text/calendar; charset=utf-8");
  }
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
    if (err instanceof BookingError) return send(res, err.status, { error: err.message });
    console.error(err);
    send(res, 500, { error: "Something went wrong." });
  });
});

server.listen(PORT, "127.0.0.1", () => console.log(`room-booking on http://127.0.0.1:${server.address().port}`));

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close();
    // Let the last save finish before exiting.
    bookings.store.queue.finally(() => process.exit(0));
  });
}
