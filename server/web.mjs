import { readFile } from "node:fs/promises";
import path from "node:path";

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const files = new Set([
  "index.html",
  "take.html",
  "makers.html",
  "receipt.html",
  "how.html",
  "proof.html",
  "styles.css",
  "site.js",
  "take.js",
  "makers.js",
  "receipt.js",
  "favicon.svg",
]);

export async function serveWeb(name) {
  if (!files.has(name)) return null;
  const file = path.join(process.cwd(), "web", name);
  const body = await readFile(file);
  return new Response(body, { headers: { "content-type": types[path.extname(name)] } });
}
