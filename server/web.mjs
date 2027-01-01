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
  "demo.html",
  "demo.js",
  "wallet.js",
  "demo.css",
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
  if (name === "stellar-sdk.js") {
    const sdk = path.join(process.cwd(), "node_modules", "@stellar", "stellar-sdk", "dist", "stellar-sdk.min.js");
    return new Response(await readFile(sdk), { headers: { "content-type": types[".js"] } });
  }
  if (!files.has(name)) return null;
  const file = path.join(process.cwd(), "web", name);
  const body = await readFile(file);
  return new Response(body, { headers: { "content-type": types[path.extname(name)] } });
}
