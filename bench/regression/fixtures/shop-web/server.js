import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGateway } from "./src/gateway.js";
import { createShop } from "./src/shop.js";
import { handleApi } from "./src/api.js";
import { serveStatic } from "./src/static.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const gateway = createGateway({ timeoutFirst: process.env.GATEWAY_TIMEOUT_FIRST === "1" });
const shop = createShop(gateway);
const port = Number(process.env.PORT ?? 5050);

const server = createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/api/")) return await handleApi(shop, gateway, req, res);
    return await serveStatic(join(here, "public"), req, res);
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(err) }));
  }
});

server.listen(port, () => console.log(`Shop running on http://localhost:${port}`));
