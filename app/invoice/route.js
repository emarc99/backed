import { invoiceStatus } from "../../server/handlers.mjs";
import { handle } from "../http.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request) {
  return handle(() => invoiceStatus(Object.fromEntries(new URL(request.url).searchParams)));
}
