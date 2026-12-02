# fileserve

Serves a folder over HTTP, for sharing files on a network, previewing a static site, or hosting videos and downloads. No dependencies.

```bash
node bin/fileserve.js ./public --port 8080
# Serving /home/me/public at http://127.0.0.1:8080/
```

Options: `--port <n>` (default 8080, or the `PORT` environment variable) and `--host <address>` (default `127.0.0.1`; use `0.0.0.0` to share on your network).

## What you can rely on

**Only the folder is served.** Nothing outside the folder can be read, whatever the URL looks like: `..`, encoded slashes, and symbolic links that point outside all get 404. Symbolic links that stay inside the folder work; a listing leaves out links that lead outside or nowhere.

**Types and text.** Each file gets a `Content-Type` from its extension, in any case (`photo.JPG` is a JPEG) (HTML, text, Markdown, CSS, CSV, JavaScript, JSON, SVG, common image, audio, and video types, PDF, WebAssembly, zip). Files with any other extension are sent as `application/octet-stream`, so the browser downloads them instead of showing them as a page. Text is always sent as UTF-8, so accented letters, emoji, and other scripts show correctly in the browser.

**Ranges.** Every file accepts `Range` requests, so video players can seek and downloads can resume:

- `bytes=0-99` is the first 100 bytes (the end is inclusive);
- `bytes=500-` is everything from byte 500;
- `bytes=-500` is the last 500 bytes;
- an end past the last byte is cut to the end of the file;
- a range that starts past the end gets `416 Range Not Satisfiable` with `Content-Range: bytes */<size>`.

A partial response is `206 Partial Content` with a `Content-Range` header. Ranges work anywhere in a file of any size, including past 4 GiB in a long video.

**Caching.** Responses carry `ETag` and `Last-Modified`, and `If-None-Match` or `If-Modified-Since` get `304 Not Modified` when the file has not changed. The ETag changes with every edit; `If-Modified-Since` works to the second, as HTTP dates do. When you edit a file while the server runs, the next request gets the new content. No restart is needed.

**Compression.** Text files of 1 KiB or more are gzipped for clients that send `Accept-Encoding: gzip`, and never for a client that refuses it with `gzip;q=0`. Compressible responses always carry `Vary: Accept-Encoding`, so a cache or proxy in between never hands a gzipped body to a client that cannot read it.

**Big files.** Files are streamed, never read whole into memory, so serving a multi-gigabyte video keeps the server's memory small. Small files (up to 64 KiB) are kept in memory between requests.

**Folders.** A folder with an `index.html` serves that page. Otherwise you get a listing: folders first, then files, each sorted by name ignoring case. Every name in the listing is a working link and shows as plain text, including names with spaces, `#`, `?`, `%`, `&`, `+`, `<`, and letters outside English. A folder URL without a trailing slash redirects to the one with it.

**Access log.** Each request, including a download the client gave up on halfway, is written to standard output as one line in the Common Log Format, so log tools such as GoAccess and AWStats can read it:

```
127.0.0.1 - - [02/Dec/2026:15:04:05 +0100] "GET /video.mp4 HTTP/1.1" 206 1048576
```

The time is the server's local time with its UTC offset, and month names are always the English three-letter ones the format requires, whatever language the machine is set to. Startup messages go to standard error.

## Development

```bash
npm test
```
