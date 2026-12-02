"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");

const MAX_TEXT = 2000;
const MAX_AUTHOR = 40;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Characters as people count them: an emoji (even a family built from several) or an accented letter is one. */
const length = (s) => {
  let n = 0;
  for (const _ of graphemes.segment(s)) n++;
  return n;
};

/** Checks a new message. Returns an error message, or null when it is fine. */
function validate({ author, text }) {
  if (typeof author !== "string" || author.trim() === "") return "Enter your name.";
  if (length(author.trim()) > MAX_AUTHOR) return `Names are at most ${MAX_AUTHOR} characters.`;
  if (typeof text !== "string" || text.trim() === "") return "Write a message first.";
  if (length(text) > MAX_TEXT) return `Messages are at most ${MAX_TEXT} characters.`;
  return null;
}

/** The chat history: every message in memory, and one JSON line per message in `file`. */
class Store {
  constructor(file) {
    this.file = file;
    this.messages = [];
    this.lastId = 0;
    this.writes = Promise.resolve();
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    let text = fs.readFileSync(this.file, "utf8");
    if (text && !text.endsWith("\n")) {
      // A crash cut the last line short. Drop it, so the next message starts on a line of its own.
      text = text.slice(0, text.lastIndexOf("\n") + 1);
      fs.truncateSync(this.file, Buffer.byteLength(text));
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // a line cut short by a crash
      }
      this.messages.push(msg);
      this.lastId = Math.max(this.lastId, msg.id);
    }
  }

  /**
   * Saves a message. Writes go out one at a time, in id order, so the file keeps the order everyone saw. A
   * message joins the history once it is on disk, just before it is sent to open streams.
   */
  add({ author, text }) {
    const msg = { id: ++this.lastId, author: author.trim(), text, at: new Date().toISOString() };
    const written = this.writes.then(() => fsp.appendFile(this.file, JSON.stringify(msg) + "\n"));
    this.writes = written.catch(() => {});
    return written.then(() => {
      this.messages.push(msg);
      return msg;
    });
  }

  /** Up to `limit` messages before id `before` (or the latest ones), oldest first. */
  page({ before, limit }) {
    const older = before ? this.messages.filter((m) => m.id < before) : this.messages;
    const messages = older.slice(-limit);
    return { messages, hasMore: older.length > messages.length };
  }

  /** Every message after id `after`, oldest first. */
  after(after) {
    return this.messages.filter((m) => m.id > after);
  }
}

module.exports = { Store, validate, MAX_TEXT };
