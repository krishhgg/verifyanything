"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");

const MAX_TEXT = 2000;
const MAX_AUTHOR = 40;

/** Characters as people count them: an emoji or an accented letter is one. */
const length = (s) => [...s].length;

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
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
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

  async add({ author, text }) {
    const msg = { id: ++this.lastId, author: author.trim(), text, at: new Date().toISOString() };
    this.messages.push(msg);
    await fsp.appendFile(this.file, JSON.stringify(msg) + "\n");
    return msg;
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
