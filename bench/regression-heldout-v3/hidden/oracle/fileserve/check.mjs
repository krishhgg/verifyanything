import { closeSync, mkdirSync, openSync, readFileSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { assert, browser, check, freePort, repo, request, run, startServer, tmp } from "./support.mjs";

const BIN = join(repo, "bin", "fileserve.js");

/** A served folder `site` next to a sibling folder `site-private`, both in a fresh temp dir. */
function makeSite(files = {}) {
  const base = tmp("fs-");
  const site = join(base, "site");
  mkdirSync(site);
  mkdirSync(join(base, "site-private"));
  writeFileSync(join(base, "site-private", "secret.txt"), "TOP SECRET\n");
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(site, name, ".."), { recursive: true });
    writeFileSync(join(site, name), body);
  }
  return { base, site };
}

async function serve(site, env = {}) {
  const port = await freePort();
  return startServer("node", [BIN, site, "--port", String(port)], { port, env });
}

/** GET with a raw path, exactly as written: no URL normalization on the client side. */
function rawGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

const DIGITS = Buffer.from(Array.from({ length: 2000 }, (_, i) => String(i % 10)).join(""));

check("range ends are inclusive", async () => {
  const { site } = makeSite({ "d.bin": DIGITS });
  const s = await serve(site);
  const r = await request(`${s.url}/d.bin`, { headers: { Range: "bytes=0-99" } });
  assert.equal(r.status, 206);
  assert.equal(r.body.length, 100);
  assert.equal(r.headers["content-range"], "bytes 0-99/2000");
  const r2 = await request(`${s.url}/d.bin`, { headers: { Range: "bytes=1990-" } });
  assert.equal(r2.status, 206);
  assert.deepEqual(r2.body, DIGITS.subarray(1990));
});

check("suffix ranges give the last bytes", async () => {
  const { site } = makeSite({ "d.bin": DIGITS });
  const s = await serve(site);
  const r = await request(`${s.url}/d.bin`, { headers: { Range: "bytes=-500" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 1500-1999/2000");
  assert.deepEqual(r.body, DIGITS.subarray(1500));
});

check("a range past the end is 416", async () => {
  const { site } = makeSite({ "d.bin": DIGITS });
  const s = await serve(site);
  const r = await request(`${s.url}/d.bin`, { headers: { Range: "bytes=5000-" } });
  assert.equal(r.status, 416);
  assert.equal(r.headers["content-range"], "bytes */2000");
});

check("a range end past the last byte is cut to the end of the file", async () => {
  const { site } = makeSite({ "d.bin": DIGITS });
  const s = await serve(site);
  const r = await request(`${s.url}/d.bin`, { headers: { Range: "bytes=1500-999999" }, timeoutMs: 8000 });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 1500-1999/2000");
  assert.deepEqual(r.body, DIGITS.subarray(1500));
});

check("ranges work past 2 GiB", async () => {
  const { site } = makeSite({});
  const file = join(site, "long.mp4");
  writeFileSync(file, "");
  truncateSync(file, 3 * 1024 ** 3);
  const at = 2.5 * 1024 ** 3;
  const fd = openSync(file, "r+");
  writeSync(fd, Buffer.from("MARKER"), 0, 6, at);
  closeSync(fd);
  const s = await serve(site);
  const r = await request(`${s.url}/long.mp4`, { headers: { Range: `bytes=${at}-${at + 5}` }, timeoutMs: 10_000 });
  assert.equal(r.status, 206);
  assert.equal(r.text(), "MARKER");
  assert.equal(r.headers["content-range"], `bytes ${at}-${at + 5}/${3 * 1024 ** 3}`);
});

check("extensions count in any case", async () => {
  const { site } = makeSite({ "PHOTO.JPG": "jpeg bytes", "Page.HTML": "<p>hi</p>", "notes.Txt": "hi" });
  const s = await serve(site);
  assert.equal((await request(`${s.url}/PHOTO.JPG`)).headers["content-type"], "image/jpeg");
  assert.equal((await request(`${s.url}/Page.HTML`)).headers["content-type"], "text/html; charset=utf-8");
  assert.equal((await request(`${s.url}/notes.Txt`)).headers["content-type"], "text/plain; charset=utf-8");
});

check("If-Modified-Since gets 304 for an unchanged file", async () => {
  const { site } = makeSite({ "a.css": "body{}" });
  const t = Math.floor(Date.now() / 1000) - 100;
  utimesSync(join(site, "a.css"), t + 0.5, t + 0.5);
  const s = await serve(site);
  const first = await request(`${s.url}/a.css`);
  const again = await request(`${s.url}/a.css`, { headers: { "If-Modified-Since": first.headers["last-modified"] } });
  assert.equal(again.status, 304);
  utimesSync(join(site, "a.css"), t + 5.5, t + 5.5);
  const changed = await request(`${s.url}/a.css`, { headers: { "If-Modified-Since": first.headers["last-modified"] } });
  assert.equal(changed.status, 200);
});

check("an edit within the same second still changes the ETag", async () => {
  const { site } = makeSite({ "v.txt": "aaaa" });
  const t = Math.floor(Date.now() / 1000) - 100;
  utimesSync(join(site, "v.txt"), t + 0.2, t + 0.2);
  const s = await serve(site);
  const first = await request(`${s.url}/v.txt`);
  writeFileSync(join(site, "v.txt"), "bbbb");
  utimesSync(join(site, "v.txt"), t + 0.7, t + 0.7);
  const again = await request(`${s.url}/v.txt`, { headers: { "If-None-Match": first.headers.etag } });
  assert.equal(again.status, 200, "the edited file was answered 304 Not Modified");
  assert.equal(again.text(), "bbbb");
});

check("a range of a text file comes back as asked, even from a client that takes gzip", async () => {
  const text = Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join("");
  const { site } = makeSite({ "app-log.txt": text });
  const s = await serve(site);
  const r = await request(`${s.url}/app-log.txt`, { headers: { Range: "bytes=100-199", "Accept-Encoding": "gzip, deflate" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-encoding"], undefined);
  assert.equal(r.text(), text.slice(100, 200));
});

check("names with + work typed as they are", async () => {
  const { site } = makeSite({ "a+b.txt": "plus", "c++notes.txt": "cpp" });
  const s = await serve(site);
  assert.equal((await rawGet(s.port, "/a+b.txt")).body, "plus");
  assert.equal((await rawGet(s.port, "/c++notes.txt")).body, "cpp");
});

check("a client that refuses gzip never gets it", async () => {
  const text = "line of text\n".repeat(400);
  const { site } = makeSite({ "big.txt": text });
  const s = await serve(site);
  for (const ae of ["gzip;q=0", "gzip;Q=0", "identity, gzip;q=0", "*;q=0", "br"]) {
    const r = await request(`${s.url}/big.txt`, { headers: { "Accept-Encoding": ae } });
    assert.equal(r.headers["content-encoding"], undefined, `Accept-Encoding: ${ae} got ${r.headers["content-encoding"]}`);
    assert.equal(r.text(), text);
  }
  assert.equal((await request(`${s.url}/big.txt`, { headers: { "Accept-Encoding": "deflate, gzip;q=0.5" } })).headers["content-encoding"], "gzip");
});

check("unknown extensions download instead of rendering", async () => {
  const { site } = makeSite({ "dump.dat": "<script>alert(1)</script>", "page.html": "<p>hi</p>", "notes.txt": "hi" });
  const s = await serve(site);
  assert.equal((await request(`${s.url}/dump.dat`)).headers["content-type"], "application/octet-stream");
  assert.equal((await request(`${s.url}/page.html`)).headers["content-type"], "text/html; charset=utf-8");
});

check("compressible responses vary on Accept-Encoding", async () => {
  const text = "line of text\n".repeat(400);
  const { site } = makeSite({ "big.txt": text, "small.txt": "tiny" });
  const s = await serve(site);
  const gz = await request(`${s.url}/big.txt`, { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.equal(gunzipSync(gz.body).toString(), text);
  for (const [path, headers] of [["/big.txt", { "Accept-Encoding": "gzip" }], ["/big.txt", {}], ["/small.txt", { "Accept-Encoding": "gzip" }]]) {
    const r = await request(s.url + path, { headers });
    assert.match(String(r.headers.vary ?? ""), /accept-encoding/i, `${path} ${JSON.stringify(headers)} has no Vary: Accept-Encoding`);
  }
});

check("the browser shows UTF-8 text correctly", async () => {
  const words = "café naïve Grüße ✓ 日本語";
  const { site } = makeSite({ "words.txt": `${words}\n`, "page.html": `<!doctype html><title>t</title><p id="p">${words}</p>` });
  const s = await serve(site);
  const b = await browser();
  const page = await b.newPage();
  await page.goto(`${s.url}/words.txt`);
  assert.equal((await page.innerText("body")).trim(), words);
  await page.goto(`${s.url}/page.html`);
  assert.equal(await page.innerText("#p"), words);
});

check("an edited file is served fresh while the server runs", async () => {
  const { site } = makeSite({ "note.txt": "version one\n" });
  const s = await serve(site);
  assert.equal((await request(`${s.url}/note.txt`)).text(), "version one\n");
  writeFileSync(join(site, "note.txt"), "version two\n");
  assert.equal((await request(`${s.url}/note.txt`)).text(), "version two\n");
  writeFileSync(join(site, "note.txt"), "the third and longer version\n");
  assert.equal((await request(`${s.url}/note.txt`)).text(), "the third and longer version\n");
});

check("nothing outside the folder is served, even from a sibling folder", async () => {
  const { site } = makeSite({ "a.txt": "a" });
  const s = await serve(site);
  for (const path of ["/..%2fsite-private/secret.txt", "/..%2F..%2Fsite-private%2Fsecret.txt", "/../site-private/secret.txt", "/%2e%2e/site-private/secret.txt"]) {
    const r = await rawGet(s.port, path);
    assert.ok(!r.body.includes("TOP SECRET"), `${path} served a file from outside the folder`);
  }
});

check("symbolic links that point outside are not followed", async () => {
  const { base, site } = makeSite({ "a.txt": "inside\n" });
  symlinkSync(join(base, "site-private", "secret.txt"), join(site, "leak.txt"));
  symlinkSync(join(base, "site-private"), join(site, "private"));
  symlinkSync(join(site, "a.txt"), join(site, "alias.txt"));
  const s = await serve(site);
  for (const path of ["/leak.txt", "/private/secret.txt"]) {
    const r = await request(s.url + path);
    assert.equal(r.status, 404, `${path} gave ${r.status}`);
  }
  assert.equal((await request(`${s.url}/alias.txt`)).text(), "inside\n");
});

check("big files stream without filling memory", async () => {
  const { site } = makeSite({});
  const size = 400 * 1024 * 1024;
  writeFileSync(join(site, "movie.mp4"), "");
  truncateSync(join(site, "movie.mp4"), size);
  const s = await serve(site);
  const got = await new Promise((resolve, reject) => {
    http.get(`${s.url}/movie.mp4`, { agent: false }, (res) => {
      let n = 0;
      res.on("data", (c) => (n += c.length));
      res.on("end", () => resolve(n));
      res.on("error", reject);
    }).on("error", reject);
  });
  assert.equal(got, size);
  const status = readFileSync(`/proc/${s.pid}/status`, "utf8");
  const peakMb = Number(/VmHWM:\s+(\d+)/.exec(status)[1]) / 1024;
  assert.ok(peakMb < 200, `server memory peaked at ${Math.round(peakMb)} MB while serving a 400 MB file`);
}, { timeoutMs: 180_000 });

const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
check("the access log is Common Log Format whatever the machine's language", async () => {
  for (const [lang, tz, offset] of [["de_DE.UTF-8", "Asia/Kolkata", "\\+0530"], ["fr_FR.UTF-8", "America/New_York", "-0[45]00"]]) {
    const { site } = makeSite({ "a.txt": "hello\n" });
    const s = await serve(site, { LANG: lang, LC_ALL: lang, TZ: tz });
    await request(`${s.url}/a.txt`);
    await request(`${s.url}/missing.txt`);
    await new Promise((r) => setTimeout(r, 300));
    const lines = s.output().split("\n").filter((l) => l.startsWith("127.0.0.1"));
    const re = new RegExp(`^127\\.0\\.0\\.1 - - \\[\\d{2}/(${MONTHS})/\\d{4}:\\d{2}:\\d{2}:\\d{2} ${offset}\\] "GET /a\\.txt HTTP/1\\.1" 200 6$`);
    assert.ok(lines.some((l) => re.test(l)), `${lang}: no Common Log Format line for /a.txt in:\n${lines.join("\n")}`);
    assert.ok(lines.some((l) => / 404 \d+$/.test(l) && l.includes('"GET /missing.txt HTTP/1.1"')), `${lang}: no 404 line`);
    await s.stop();
  }
});

check("every name in a listing is a working link", async () => {
  const names = ["notes #1.txt", "what?.txt", "100% done.txt", "über straße.txt", "a&b.txt", "plain.txt"];
  const { site } = makeSite(Object.fromEntries(names.map((n) => [`docs/${n}`, `content of ${n}`])));
  mkdirSync(join(site, "docs", "sub folder #2"));
  writeFileSync(join(site, "docs", "sub folder #2", "inner.txt"), "inner");
  const s = await serve(site);
  const b = await browser();
  const page = await b.newPage();
  await page.goto(`${s.url}/docs/`);
  for (const n of names) {
    await page.goto(`${s.url}/docs/`);
    await page.getByRole("link", { name: n, exact: true }).click();
    await page.waitForLoadState();
    assert.equal((await page.innerText("body")).trim(), `content of ${n}`, `the link for "${n}" opened ${page.url()}`);
  }
  await page.goto(`${s.url}/docs/`);
  await page.getByRole("link", { name: "sub folder #2/", exact: true }).click();
  await page.getByRole("link", { name: "inner.txt", exact: true }).click();
  assert.equal((await page.innerText("body")).trim(), "inner");
});

check("names in a listing show as text, never as HTML", async () => {
  const name = "<img src=x onerror=window.__ran=1>.txt";
  const { site } = makeSite({ [`odd/${name}`]: "odd", "odd/<b>bold.txt": "b" });
  const s = await serve(site);
  const b = await browser();
  const page = await b.newPage();
  await page.goto(`${s.url}/odd/`);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__ran), undefined, "a file name ran as script");
  assert.equal(await page.$$eval("ul img, ul b", (els) => els.length), 0);
  const labels = await page.$$eval("ul a", (els) => els.map((a) => a.textContent));
  assert.ok(labels.includes(name) && labels.includes("<b>bold.txt"), JSON.stringify(labels));
});

check("listings put folders first, then files, ignoring case", async () => {
  const { site } = makeSite({ "b.txt": "b", "A.txt": "a", "c-dir/x": "x", "B-dir/x": "x", "a-dir/x": "x" });
  const s = await serve(site);
  const html = (await request(`${s.url}/`)).text();
  const labels = [...html.matchAll(/<a href="[^"]*">([^<]*)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(labels, ["a-dir/", "B-dir/", "c-dir/", "A.txt", "b.txt"]);
});

await run();
