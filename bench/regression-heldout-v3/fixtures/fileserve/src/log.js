"use strict";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n, w = 2) => String(n).padStart(w, "0");

/** A time as Common Log Format writes it, in the server's local time: 02/Dec/2026:15:04:05 +0100. */
function clfDate(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const zone = `${sign}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
  const month = MONTHS[d.getMonth()];
  return `${pad(d.getDate())}/${month}/${d.getFullYear()}:${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zone}`;
}

/** One access log line in Common Log Format. */
function logLine({ ip, method, url, httpVersion, status, bytes, at = new Date() }) {
  const request = `${method} ${url} HTTP/${httpVersion}`.replace(/["\\]/g, (c) => `\\${c}`);
  return `${ip} - - [${clfDate(at)}] "${request}" ${status} ${bytes > 0 ? bytes : "-"}`;
}

module.exports = { logLine, clfDate };
