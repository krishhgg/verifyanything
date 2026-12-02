#!/usr/bin/env node
"use strict";
const { relative, duration } = require("../lib/index.js");

const USAGE = `usage:
  when-words relative <date> [--now <date>] [--locale <tag>] [--tz <zone>]
  when-words duration <milliseconds> [--locale <tag>] [--long] [--largest <n>]`;

function fail(message) {
  process.stderr.write(`when-words: ${message}\n${USAGE}\n`);
  process.exit(2);
}

const [command, value, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === "--long") flags.long = true;
  else if (["--now", "--locale", "--tz", "--largest"].includes(a)) {
    if (rest[i + 1] === undefined) fail(`${a} needs a value`);
    flags[a.slice(2)] = rest[++i];
  } else fail(`unknown option ${a}`);
}

try {
  if (command === "relative" && value !== undefined) {
    const now = flags.now === undefined ? new Date() : /^-?\d+$/.test(flags.now) ? Number(flags.now) : flags.now;
    const date = /^-?\d+$/.test(value) ? Number(value) : value;
    console.log(relative(date, { now, locale: flags.locale, timeZone: flags.tz }));
  } else if (command === "duration" && value !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(value)) fail(`duration needs a number of milliseconds, got ${JSON.stringify(value)}`);
    const ms = Number(value);
    console.log(duration(ms, { locale: flags.locale, style: flags.long ? "long" : "short", largest: flags.largest === undefined ? 2 : Number(flags.largest) }));
  } else fail("expected a command");
} catch (err) {
  if (err instanceof TypeError || err instanceof RangeError) fail(err.message.replace(/^when-words: /, ""));
  throw err;
}
