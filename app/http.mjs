import { encodeJson } from "../server/handlers.mjs";
import { errorResponse } from "../server/payments.mjs";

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
    const { status, body } = errorResponse(error);
    return json(body, status);
  }
}
