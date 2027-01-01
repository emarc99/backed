import { demoConfig } from "../../server/handlers.mjs";
import { handle } from "../http.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(demoConfig);
}
