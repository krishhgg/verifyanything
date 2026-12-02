"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Store, validate } = require("./store");

const PUBLIC = path.join(__dirname, "..", "public");
const STATIC = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"] };

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      // Too large: keep reading (and dropping) the rest, so the client gets the 413 instead of a reset. Give up
      // on a body many times over the limit.
      if (size > 16 * limit) req.destroy();
      else if (size <= limit) chunks.push(c);
    });
    req.on("end", () => (size > limit ? reject(Object.assign(new Error("too large"), { status: 413 })) : resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

function createApp({ file }) {
  const store = new Store(file);
  store.load();
  const clients = new Set();

  function sendEvent(res, msg) {
    res.write(`id: ${msg.id}\ndata: ${JSON.stringify(msg)}\n\n`);
  }

  function stream(req, res, url) {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write("retry: 1000\n\n");
    // A reconnecting browser sends the last id it saw; send what it missed.
    const last = Number(req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? NaN);
    if (Number.isInteger(last)) for (const msg of store.after(last)) sendEvent(res, msg);
    clients.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && STATIC[url.pathname]) {
      const [name, type] = STATIC[url.pathname];
      res.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-cache" });
      return res.end(fs.readFileSync(path.join(PUBLIC, name)));
    }
    if (url.pathname === "/api/stream" && req.method === "GET") return stream(req, res, url);
    if (url.pathname === "/api/messages" && req.method === "GET") {
      if (url.searchParams.has("after")) {
        const after = Number(url.searchParams.get("after"));
        if (!Number.isInteger(after) || after < 0) return json(res, 400, { error: "after must be a message id" });
        return json(res, 200, { messages: store.after(after).slice(0, 500) });
      }
      const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : null;
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
      if (before !== null && (!Number.isInteger(before) || before < 1)) return json(res, 400, { error: "before must be a message id" });
      return json(res, 200, store.page({ before, limit }));
    }
    if (url.pathname === "/api/messages" && req.method === "POST") {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        return json(res, err.status ?? 400, { error: err.status === 413 ? "Message too large." : "Send JSON with author and text." });
      }
      const problem = validate(body ?? {});
      if (problem) return json(res, 400, { error: problem });
      const msg = await store.add(body);
      for (const c of clients) sendEvent(c, msg);
      return json(res, 201, msg);
    }
    json(res, 404, { error: "Not found" });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: "Something went wrong." });
      else res.end();
    });
  });

  return {
    server,
    store,
    close() {
      for (const c of clients) c.end();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

module.exports = { createApp };
