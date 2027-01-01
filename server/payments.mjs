// Pure helpers for the payment API: input validation, price headroom and error names.
// No network access here, so `node --test` covers it offline.
import { StrKey } from "@stellar/stellar-sdk";

export const PRICE_SCALE = 10n ** 18n;
export const MAX_ORDERS = 20;
const MAX_AMOUNT = 10n ** 18n;
const INVOICE_ID = /^[A-Za-z0-9 ._:#/-]{1,64}$/;

/** A request the client got wrong. Served as HTTP 400. */
export class InputError extends Error {
  constructor(reason, detail) {
    super(detail);
    this.name = "InputError";
    this.reason = reason;
  }
}

export function parseAddress(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!StrKey.isValidEd25519PublicKey(text) && !StrKey.isValidContract(text)) {
    throw new InputError("invalid-address", `${field} must be a Stellar account (G...) or contract (C...) address.`);
  }
  return text;
}

export function parseInvoiceId(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!INVOICE_ID.test(text)) {
    throw new InputError("invalid-invoice-id", "Invoice ID must be 1 to 64 letters, digits, spaces or . _ : # / -");
  }
  return text;
}

/** Positive integer amount in stroops (7 decimals), sent as a string. */
export function parseStroops(value, field) {
  if (typeof value !== "string" || !/^\d{1,19}$/.test(value)) {
    throw new InputError("invalid-amount", `${field} must be a whole number of stroops.`);
  }
  const amount = BigInt(value);
  if (amount <= 0n || amount > MAX_AMOUNT) {
    throw new InputError("invalid-amount", `${field} must be above zero.`);
  }
  return amount;
}

export function parseOrderIds(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ORDERS) {
    throw new InputError("invalid-orders", `orderIds must list 1 to ${MAX_ORDERS} AXIS orders.`);
  }
  return value.map((id) => {
    if (typeof id !== "string" || !/^\d{1,39}$/.test(id)) {
      throw new InputError("invalid-orders", "Each order id must be a decimal string.");
    }
    const parsed = BigInt(id);
    if (parsed > (1n << 128n) - 1n) throw new InputError("invalid-orders", "Order id is outside the AXIS range.");
    return parsed;
  });
}

/**
 * AXIS refuses any single order priced above max_xlm / usdc, so the maximum has to cover the most
 * expensive order listed, not only the blended quote. Adds 1% headroom. Unused XLM is refunded.
 */
export function suggestedMaxXlm(quotedXlm, usdc, prices) {
  const worst = prices.reduce((high, price) => (price > high ? price : high), 0n);
  const atWorst = (usdc * worst + PRICE_SCALE - 1n) / PRICE_SCALE;
  const base = atWorst > quotedXlm ? atWorst : quotedXlm;
  return base + base / 100n + 1n;
}

const PAY_ERRORS = {
  101: "invalid-amount",
  102: "invalid-invoice-id",
  103: "invalid-merchant",
  104: "already-paid",
  105: "merchant-cannot-receive",
  106: "underfilled",
  107: "not-issued",
  108: "amount-mismatch",
  109: "already-issued",
};

/** Names a contract error code from Backed (1xx), AXIS (7xx) or a Stellar asset contract (1-13). */
export function errorReason(code) {
  if (code === null || code === undefined) return "simulation-failed";
  if (PAY_ERRORS[code]) return PAY_ERRORS[code];
  if (code === 709) return "not-filled";
  if (code >= 700 && code < 800) return "axis-error";
  if (code === 10) return "insufficient-xlm";
  if (code === 13) return "merchant-cannot-receive";
  return "token-error";
}

export function contractCode(text) {
  const match = /Error\(Contract, #(\d+)\)/.exec(String(text ?? ""));
  return match ? Number(match[1]) : null;
}

export function errorResponse(error) {
  if (error instanceof InputError) {
    return { status: 400, body: { ok: false, reason: error.reason, detail: error.message } };
  }
  if (error instanceof SyntaxError) {
    return { status: 400, body: { ok: false, reason: "invalid-json", detail: "The request body is not valid JSON." } };
  }
  // Upstream client errors may include private RPC URLs and request headers.
  console.error("Backed request failed", error?.name ?? "Error");
  return { status: 500, body: { ok: false, reason: "server-error", detail: "The server could not finish this request." } };
}
