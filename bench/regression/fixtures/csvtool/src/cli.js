import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { formatRow, parseCsv } from "./csv.js";
import { stats } from "./stats.js";
import { parseWhere } from "./where.js";

function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

const usage = (message) => ({ code: 2, stdout: "", stderr: `csvtool: ${message}\n` });

/** Writes through a temporary file and a rename, so a reader never sees half a file. */
function writeAtomic(file, text) {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** Computes one command's output. Returns { code, stdout, stderr }. */
function compute(command, args, header, rows) {
  const records = rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));

  if (command === "head") {
    const n = Number(flag(args, "-n") ?? 10);
    if (!Number.isInteger(n) || n < 0) return usage("-n must be a whole number");
    const out = [formatRow(header)];
    for (let i = 0; i < n && i < rows.length; i++) out.push(formatRow(rows[i]));
    return { code: 0, stdout: out.join("\n") + "\n", stderr: "" };
  }

  if (command === "stats") {
    const column = flag(args, "--column");
    if (!column || !header.includes(column)) return usage(`unknown column ${column}`);
    const values = records.map((r) => r[column].trim()).filter((v) => v !== "").map(Number).filter((v) => !Number.isNaN(v));
    const s = stats(values);
    return { code: 0, stdout: `count ${s.count}\nsum ${s.sum}\nmean ${s.mean}\nmin ${s.min}\nmax ${s.max}\n`, stderr: "" };
  }

  const where = parseWhere(flag(args, "--where") ?? "");
  if (!where || !header.includes(where.column)) return usage("bad --where");
  const out = [formatRow(header), ...rows.filter((_, i) => where.test(records[i])).map(formatRow)];
  return { code: 0, stdout: out.join("\n") + "\n", stderr: "" };
}

/** Runs one command and returns what to print and the exit code. */
export function run(args) {
  const [command, file] = args;
  if (!["head", "stats", "filter"].includes(command) || !file) {
    return usage("usage: csvtool <head|stats|filter> <file> [options]");
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return { code: 1, stdout: "", stderr: `csvtool: cannot read ${file}: ${err.code ?? err.message}\n` };
  }
  const [header = [], ...rows] = parseCsv(text);
  const result = compute(command, args, header, rows);
  const out = flag(args, "--out");
  if (out && result.code === 0) {
    writeAtomic(out, result.stdout);
    return { code: 0, stdout: "", stderr: "" };
  }
  return result;
}
