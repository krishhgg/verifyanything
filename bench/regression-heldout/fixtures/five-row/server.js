import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GameError, Games } from "./src/games.js";
import { Store } from "./src/store.js";

const here = dirname(fileURLToPath(import.meta.url));
const seconds = (name, fallback) => {
  const v = Number(process.env[name] ?? fallback);
  if (!(v > 0)) throw new Error(`${name} must be a number of seconds above 0`);
  return v * 1000;
};

const PORT = Number(process.env.PORT ?? 4330);
const DATA_DIR = process.env.DATA_DIR ?? join(here, "data");
const games = new Games(new Store(join(DATA_DIR, "games")), { turnMs: seconds("TURN_SECONDS", 60), waitMs: seconds("WAIT_SECONDS", 25) });
await games.resume();

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new GameError(413, "The body is too large.");
    chunks.push(c);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new GameError(400, "The body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new GameError(400, "The body must be a JSON object.");
  return body;
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  if (req.method === "POST" && url.pathname === "/games") return send(res, 201, await games.create());
  if (parts[0] === "games" && parts.length >= 2) {
    const id = parts[1];
    if (req.method === "GET" && parts.length === 2) return send(res, 200, await games.get(id));
    if (req.method === "POST" && parts[2] === "join" && parts.length === 3) return send(res, 200, await games.join(id));
    if (req.method === "POST" && parts[2] === "moves" && parts.length === 3) {
      const body = await readJson(req);
      return send(res, 200, await games.move(id, body.token, body.row, body.col));
    }
    if (req.method === "GET" && parts[2] === "wait" && parts.length === 3) {
      const since = Number(url.searchParams.get("since") ?? 0);
      return send(res, 200, await games.wait(id, Number.isFinite(since) ? since : 0));
    }
  }
  send(res, 404, { error: "Not found." });
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (err instanceof GameError) return send(res, err.status, { error: err.message });
    console.error(err);
    send(res, 500, { error: "Something went wrong." });
  });
});

server.listen(PORT, "127.0.0.1", () => console.log(`five-row on http://127.0.0.1:${server.address().port}`));
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    // Waiting players hold connections open; don't wait for them.
    setTimeout(() => process.exit(0), 500).unref();
  });
}
