import { serveWeb } from "../../server/web.mjs";

export const runtime = "nodejs";

const pages = {
  "": "index.html",
  take: "take.html",
  "take.html": "take.html",
  makers: "makers.html",
  "makers.html": "makers.html",
  receipt: "receipt.html",
  "receipt.html": "receipt.html",
  how: "how.html",
  "how.html": "how.html",
  proof: "proof.html",
  "proof.html": "proof.html",
  "styles.css": "styles.css",
  "site.js": "site.js",
  "take.js": "take.js",
  "makers.js": "makers.js",
  "receipt.js": "receipt.js",
  "book.js": "book.js",
  "book.json": "book.json",
  "mainnet-audit.json": "mainnet-audit.json",
};

export async function GET(_request, { params }) {
  const slug = (await params).slug ?? [];
  const key = slug.join("/");
  const name = slug.length <= 1 ? pages[key] : null;
  const page = name ? await serveWeb(name) : null;
  if (page) return page;
  return new Response(JSON.stringify({ ok: false, reason: "not-found" }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
}
