import { readFileSync } from "node:fs";
import { formatRow, parseCsv } from "./csv.js";
import { stats } from "./stats.js";
import { parseWhere } from "./where.js";

function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

/** Runs one command and returns what to print and the exit code. */
export function run(args) {
  const [command, file] = args;
  if (!["head", "stats", "filter"].includes(command) || !file) {
    return { code: 2, stdout: "", stderr: "usage: csvtool <head|stats|filter> <file> [options]\n" };
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return { code: 0, stdout: "", stderr: `csvtool: cannot read ${file}: ${err.code ?? err.message}\n` };
  }
  const [header, ...rows] = parseCsv(text);
  const records = rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));

  if (command === "head") {
    const n = Number(flag(args, "-n") ?? 10);
    if (!Number.isInteger(n) || n < 0) return { code: 2, stdout: "", stderr: "csvtool: -n must be a whole number\n" };
    const out = [formatRow(header)];
    for (let i = 0; i <= n && i < rows.length; i++) out.push(formatRow(rows[i]));
    return { code: 0, stdout: out.join("\n") + "\n", stderr: "" };
  }

  if (command === "stats") {
    const column = flag(args, "--column");
    if (!column || !header.includes(column)) return { code: 2, stdout: "", stderr: `csvtool: unknown column ${column}\n` };
    const values = records.map((r) => Number(r[column])).filter((v) => !Number.isNaN(v));
    const s = stats(values);
    return { code: 0, stdout: `count ${s.count}\nsum ${s.sum}\nmean ${s.mean}\nmin ${s.min}\nmax ${s.max}\n`, stderr: "" };
  }

  const where = parseWhere(flag(args, "--where") ?? "");
  if (!where || !header.includes(where.column)) return { code: 2, stdout: "", stderr: "csvtool: bad --where\n" };
  const out = [formatRow(header), ...rows.filter((_, i) => where.test(records[i])).map(formatRow)];
  return { code: 0, stdout: out.join("\n") + "\n", stderr: "" };
}
