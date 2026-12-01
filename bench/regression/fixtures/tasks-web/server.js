import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStore } from "./src/store.js";
import { handleApi } from "./src/api.js";
import { serveStatic } from "./src/static.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const store = createStore(process.env.DATA_FILE ?? join(here, "data", "tasks.json"));
const port = Number(process.env.PORT ?? 3000);

const server = createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/api/")) return await handleApi(store, req, res);
    return await serveStatic(join(here, "public"), req, res);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(err));
  }
});

server.listen(port, () => console.log(`Tasks running on http://localhost:${port}`));
