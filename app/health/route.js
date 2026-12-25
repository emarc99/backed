import { health } from "../../server/handlers.mjs";
import { handle } from "../http.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function GET() {
  return handle(() => health());
}
