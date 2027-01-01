import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoConfig, encodeJson, health, invoiceStatus, issue, prepare, preview, readFreighter, result } from "./handlers.mjs";
import { InputError, errorResponse } from "./payments.mjs";
import { serveWeb } from "./web.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(root, "..", "web");
const port = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 16 * 1024;
const POSTS = { "/issue": issue, "/preview": preview, "/prepare": prepare, "/result": result };
const PAGES = {
  "/": "index.html",
  "/demo": "demo.html",
  "/pay": "take.html",
  "/take": "take.html",
  "/makers": "makers.html",
  "/receipt": "receipt.html",
  "/how": "how.html",
  "/proof": "proof.html",
};
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml" };

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(encodeJson(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new InputError("too-large", "The request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function serveFile(res, pathname) {
  const file = path.resolve(webRoot, PAGES[pathname] ?? pathname.replace(/^\/+/, ""));
  if (!file.startsWith(webRoot + path.sep)) return false;
  try {
    if (!(await stat(file)).isFile()) return false;
  } catch {
    return false;
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
  res.end(await readFile(file));
  return true;
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/demo-config") return send(res, 200, demoConfig());
    if (req.method === "GET" && url.pathname === "/stellar-sdk.js") {
      const sdk = await serveWeb("stellar-sdk.js");
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(Buffer.from(await sdk.arrayBuffer()));
    }
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, await health());
    if (req.method === "GET" && url.pathname === "/invoice") {
      return send(res, 200, await invoiceStatus(Object.fromEntries(url.searchParams)));
    }
    if (req.method === "POST" && Object.hasOwn(POSTS, url.pathname)) {
      return send(res, 200, await POSTS[url.pathname](await readBody(req)));
    }
    if (req.method === "GET" && url.pathname === "/freighter-api.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(await readFreighter());
    }
    if (req.method === "GET" && (await serveFile(res, url.pathname))) return;
    send(res, 404, { ok: false, reason: "not-found" });
  } catch (error) {
    if (res.headersSent) return res.end();
    const { status, body } = errorResponse(error);
    send(res, status, body);
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`Backed on http://127.0.0.1:${port}`);
});
