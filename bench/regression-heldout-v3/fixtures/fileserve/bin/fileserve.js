#!/usr/bin/env node
"use strict";
const { createServer } = require("../src/server");

const args = process.argv.slice(2);
let dir = ".";
let port = Number(process.env.PORT || 8080);
let host = "127.0.0.1";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port") port = Number(args[++i]);
  else if (args[i] === "--host") host = args[++i];
  else if (args[i].startsWith("--")) {
    console.error(`fileserve: unknown option ${args[i]}`);
    process.exit(2);
  } else dir = args[i];
}

let server;
try {
  server = createServer(dir);
} catch (err) {
  console.error(`fileserve: cannot serve ${dir}: ${err.message}`);
  process.exit(1);
}
server.listen(port, host, () => {
  console.error(`Serving ${server.root} at http://${host}:${port}/`);
});
// Stop soon: a download in progress would otherwise keep the server alive. Cut the connections, give their
// log lines a moment to be written, flush standard output, then exit.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close();
    server.closeAllConnections();
    setTimeout(() => process.stdout.write("", () => process.exit(0)), 100);
  });
}
