"use strict";
const { createApp } = require("./src/app");

const port = Number(process.env.PORT || 4180);
const file = process.env.CHAT_FILE || "chat.jsonl";

const app = createApp({ file });
app.server.listen(port, "127.0.0.1", () => {
  console.log(`Chat running at http://127.0.0.1:${port}/ (history in ${file})`);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => app.close().then(() => process.exit(0)));
