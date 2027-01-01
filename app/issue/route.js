import { issue } from "../../server/handlers.mjs";
import { handle } from "../http.mjs";

export const runtime = "nodejs";

export async function POST(request) {
  return handle(async () => issue(await request.json()));
}
