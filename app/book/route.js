import { measureBook } from "../../server/measure.mjs";
import { handle } from "../http.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

let cached = null;
let cachedAt = 0;

export async function GET() {
  return handle(async () => {
    if (cached && Date.now() - cachedAt < 60_000) return cached;
    cached = await measureBook();
    cachedAt = Date.now();
    return cached;
  });
}
