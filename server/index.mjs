import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeJson, health, prepare, preview, readFreighter, takeResult } from "./handlers.mjs";
import { measureBook } from "./measure.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(encodeJson(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8") || "{}";
  return JSON.parse(raw);
}

const webRoot = path.join(root, "..", "web");
const port = Number(process.env.PORT || 8787);

createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/health") {
      send(res, 200, await health());
      return;
    }
    if (req.method === "GET" && req.url === "/book") {
      send(res, 200, await measureBook());
      return;
    }
    if (req.method === "POST" && (req.url === "/preview" || req.url === "/prepare" || req.url === "/result")) {
      const body = await readBody(req);
      if (req.url === "/preview") send(res, 200, await preview(body));
      else if (req.url === "/prepare") send(res, 200, await prepare(body));
      else send(res, 200, await takeResult(body));
      return;
    }
    if (req.method === "GET" && req.url === "/freighter-api.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(await readFreighter());
      return;
    }
    if (req.method === "GET" && existsSync(webRoot)) {
      const urlPath = (req.url ?? "/").split("?")[0];
      const pages = {
        "/": "index.html",
        "/take": "take.html",
        "/makers": "makers.html",
        "/receipt": "receipt.html",
        "/how": "how.html",
        "/proof": "proof.html",
      };
      const relative = pages[urlPath] ?? urlPath.replace(/^\/+/, "");
      const file = path.resolve(webRoot, relative);
      const rootPath = path.resolve(webRoot);
      if (file.startsWith(rootPath + path.sep) || file === rootPath) {
        try {
          const info = await stat(file);
          if (info.isFile()) {
            const ext = path.extname(file);
            const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json" };
            const body = await readFile(file);
            res.writeHead(200, { "content-type": types[ext] ?? "application/octet-stream" });
            res.end(body);
            return;
          }
        } catch {
          // Missing files fall through to the 404 below.
        }
      }
    }
    send(res, 404, { ok: false, reason: "not-found" });
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    send(res, 500, { ok: false, reason: "request-failed", detail: error.message });
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`Backed backend on http://127.0.0.1:${port}`);
});
