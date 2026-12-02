"use strict";
const path = require("node:path");

const TYPES = {
  ".html": "text/html",
  ".htm": "text/html",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".css": "text/css",
  ".csv": "text/csv",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".zip": "application/zip",
};

const TEXTUAL = (type) => type.startsWith("text/") || type === "application/javascript" || type === "application/json" || type === "image/svg+xml";

/** The Content-Type for a file name. Text is always declared as UTF-8. */
function contentType(file) {
  const type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  return TEXTUAL(type) ? `${type}; charset=utf-8` : type;
}

/** Whether a type is worth gzipping. */
function compressible(type) {
  return TEXTUAL(type.split(";")[0]);
}

module.exports = { contentType, compressible };
