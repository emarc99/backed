import { readFreighter } from "../../server/handlers.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const body = await readFreighter();
  return new Response(body, { headers: { "content-type": "text/javascript; charset=utf-8" } });
}
