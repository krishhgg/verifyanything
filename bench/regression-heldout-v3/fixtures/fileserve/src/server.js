"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { pipeline } = require("node:stream");
const zlib = require("node:zlib");
const { contentType, compressible } = require("./mime");
const { parseRange } = require("./range");
const { renderListing } = require("./listing");
const { logLine } = require("./log");

/** Files up to this size are kept in memory after the first read. */
const CACHE_LIMIT = 64 * 1024;

/** Whether an Accept-Encoding header allows gzip. A q of 0 refuses it. */
function acceptsGzip(header = "") {
  const q = {};
  for (const part of header.split(",")) {
    const [name, ...params] = part.split(";").map((x) => x.trim());
    if (!name) continue;
    const weight = params.find((p) => p.toLowerCase().startsWith("q="));
    q[name.toLowerCase()] = weight ? Number(weight.slice(2)) : 1;
  }
  const value = q.gzip ?? q["x-gzip"] ?? q["*"] ?? 0;
  return value > 0;
}

function createServer(dir, { log = (line) => process.stdout.write(line + "\n") } = {}) {
  const root = fs.realpathSync(dir);
  if (!fs.statSync(root).isDirectory()) throw new Error(`${dir} is not a folder`);
  const cache = new Map();
  /** Whether a real path (every symlink followed) is inside the folder. */
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const inside = (real) => real === root || real.startsWith(prefix);

  /** A small file's bytes, from memory when the file has not changed since it was read. */
  async function cachedBody(file, version) {
    const hit = cache.get(file);
    if (hit && hit.version === version) return hit.body;
    const body = await fsp.readFile(file);
    cache.set(file, { version, body });
    return body;
  }

  function finish(req, res, status, headers, body) {
    res.writeHead(status, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  }

  function notFound(req, res) {
    finish(req, res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found\n");
  }

  async function serveFile(req, res, file, stat) {
    const type = contentType(file);
    // The size and the nanosecond modification and change times: any edit changes this, even one that keeps the
    // size and puts the old modification time back (cp -p, rsync -t).
    const big = await fsp.stat(file, { bigint: true });
    const version = `${stat.size.toString(16)}-${big.mtimeNs.toString(16)}-${big.ctimeNs.toString(16)}`;
    const etag = `W/"${version}"`;
    const headers = { "Content-Type": type, ETag: etag, "Last-Modified": stat.mtime.toUTCString(), "Accept-Ranges": "bytes", "Cache-Control": "no-cache" };
    if (compressible(type)) headers.Vary = "Accept-Encoding";

    const inm = req.headers["if-none-match"];
    const ims = Date.parse(req.headers["if-modified-since"] ?? "");
    if ((inm && inm.split(/\s*,\s*/).includes(etag)) || (!inm && !Number.isNaN(ims) && Math.floor(stat.mtimeMs / 1000) <= Math.floor(ims / 1000))) {
      return finish(req, res, 304, headers);
    }

    const range = parseRange(req.headers.range, stat.size);
    if (range === "unsatisfiable") return finish(req, res, 416, { ...headers, "Content-Range": `bytes */${stat.size}` });
    if (range) {
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`, "Content-Length": range.end - range.start + 1 });
      if (req.method === "HEAD") return res.end();
      return pipeline(fs.createReadStream(file, range), res, () => {});
    }

    const gzip = compressible(type) && stat.size >= 1024 && acceptsGzip(req.headers["accept-encoding"]);
    if (gzip) {
      res.writeHead(200, { ...headers, "Content-Encoding": "gzip" });
      if (req.method === "HEAD") return res.end();
      return pipeline(fs.createReadStream(file), zlib.createGzip(), res, () => {});
    }

    res.writeHead(200, { ...headers, "Content-Length": stat.size });
    if (req.method === "HEAD") return res.end();
    if (stat.size <= CACHE_LIMIT) return res.end(await cachedBody(file, version));
    pipeline(fs.createReadStream(file), res, () => {});
  }

  async function serveListing(req, res, folder, urlPath) {
    const entries = [];
    for (const e of await fsp.readdir(folder, { withFileTypes: true })) {
      let st;
      try {
        // Leave out links that lead outside the folder or nowhere: they could not be opened.
        const real = await fsp.realpath(path.join(folder, e.name));
        if (!inside(real)) continue;
        st = await fsp.stat(real);
      } catch {
        continue;
      }
      entries.push({ name: e.name, dir: st.isDirectory(), size: st.size });
    }
    finish(req, res, 200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }, renderListing(urlPath, entries));
  }

  async function handle(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") return finish(req, res, 405, { Allow: "GET, HEAD" });
    // Read the path as it came: "//docs" is a path here, not a host.
    const url = new URL(`http://localhost${req.url.startsWith("/") ? req.url : `/${req.url}`}`);
    let decoded;
    try {
      decoded = decodeURIComponent(url.pathname);
    } catch {
      return finish(req, res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "Bad request\n");
    }
    if (decoded.includes("\0")) return notFound(req, res);
    let real;
    try {
      real = await fsp.realpath(path.join(root, decoded));
    } catch {
      return notFound(req, res);
    }
    // Only files inside the folder, after following every symlink.
    if (!inside(real)) return notFound(req, res);
    const stat = await fsp.stat(real);
    if (stat.isDirectory()) {
      // One leading slash only: "//docs/" would send the browser to a host named docs.
      if (!url.pathname.endsWith("/")) return finish(req, res, 301, { Location: url.pathname.replace(/^\/+/, "/") + "/" + url.search });
      const index = await fsp.realpath(path.join(real, "index.html")).catch(() => null);
      const indexStat = index && inside(index) ? await fsp.stat(index).catch(() => null) : null;
      if (indexStat?.isFile()) return serveFile(req, res, index, indexStat);
      return serveListing(req, res, real, decoded);
    }
    if (!stat.isFile()) return notFound(req, res);
    return serveFile(req, res, real, stat);
  }

  const server = http.createServer((req, res) => {
    let bytes = 0;
    // Read now: once a client hangs up, its address is gone from the socket.
    const ip = req.socket.remoteAddress ?? "-";
    const write = res.write;
    const end = res.end;
    res.write = function (chunk, ...rest) {
      if (chunk && typeof chunk !== "function") bytes += Buffer.byteLength(chunk);
      return write.call(this, chunk, ...rest);
    };
    res.end = function (chunk, ...rest) {
      if (chunk && typeof chunk !== "function") bytes += Buffer.byteLength(chunk);
      return end.call(this, chunk, ...rest);
    };
    // "close" comes for every response, including downloads the client gave up on.
    res.on("close", () => {
      log(logLine({ ip, method: req.method, url: req.url, httpVersion: req.httpVersion, status: res.statusCode, bytes }));
    });
    handle(req, res).catch((err) => {
      if (!res.headersSent) finish(req, res, 500, { "Content-Type": "text/plain; charset=utf-8" }, "Internal error\n");
      else res.destroy(err);
    });
  });
  server.root = root;
  return server;
}

module.exports = { createServer };
