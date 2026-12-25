import { encodeJson } from "../server/handlers.mjs";

export function json(body, status = 200) {
  return new Response(encodeJson(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function handle(work) {
  try {
    return json(await work());
  } catch (error) {
    return json({ ok: false, reason: "request-failed", detail: error.message }, 500);
  }
}
