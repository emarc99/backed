import { takeResult } from "../../server/handlers.mjs";
import { handle } from "../http.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request) {
  return handle(async () => takeResult(await request.json()));
}
