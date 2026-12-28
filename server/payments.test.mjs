import assert from "node:assert/strict";
import test from "node:test";
import {
  InputError,
  PRICE_SCALE,
  contractCode,
  errorReason,
  errorResponse,
  parseAddress,
  parseInvoiceId,
  parseOrderIds,
  parseStroops,
  suggestedMaxXlm,
} from "./payments.mjs";

const G = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

test("addresses accept classic accounts and contracts only", () => {
  assert.equal(parseAddress(` ${G} `, "merchant"), G);
  assert.equal(parseAddress(C, "merchant"), C);
  for (const bad of ["", "GABC", 5, undefined]) {
    assert.throws(() => parseAddress(bad, "merchant"), InputError);
  }
});

test("invoice ids are 1 to 64 safe characters", () => {
  assert.equal(parseInvoiceId(" INV-2026/01 #7 "), "INV-2026/01 #7");
  for (const bad of ["", " ", "x".repeat(65), "a\nb", "<script>", undefined]) {
    assert.throws(() => parseInvoiceId(bad), InputError);
  }
});

test("amounts are positive whole stroops sent as strings", () => {
  assert.equal(parseStroops("1000000", "usdc"), 1_000_000n);
  for (const bad of ["0", "-1", "1.5", "abc", "", 5, "9".repeat(20), undefined]) {
    assert.throws(() => parseStroops(bad, "usdc"), InputError);
  }
});

test("order lists hold 1 to 20 decimal ids", () => {
  assert.deepEqual(parseOrderIds(["1", "2"]), [1n, 2n]);
  for (const bad of [[], "1", ["x"], [1], Array(21).fill("1")]) {
    assert.throws(() => parseOrderIds(bad), InputError);
  }
});

test("the suggested maximum covers the most expensive listed order", () => {
  const price = (xlmPerUsdc) => BigInt(xlmPerUsdc) * PRICE_SCALE;
  // 0.1 USDC quoted at 0.5 XLM, but one listed order asks 9 XLM per USDC: 0.9 XLM plus 1%.
  assert.equal(suggestedMaxXlm(5_000_000n, 1_000_000n, [price(5), price(9)]), 9_090_001n);
  // A quote above every order's price wins.
  assert.equal(suggestedMaxXlm(10_000_000n, 1_000_000n, [price(5)]), 10_100_001n);
});

test("contract errors are named by their source", () => {
  assert.equal(contractCode("HostError: Error(Contract, #104)\nEvent log"), 104);
  assert.equal(contractCode("boom"), null);
  assert.equal(errorReason(104), "already-paid");
  assert.equal(errorReason(105), "merchant-cannot-receive");
  assert.equal(errorReason(709), "not-filled");
  assert.equal(errorReason(730), "axis-error");
  assert.equal(errorReason(10), "insufficient-xlm");
  assert.equal(errorReason(null), "simulation-failed");
});

test("client mistakes are 400 with a reason, anything else is a generic 500", () => {
  assert.equal(errorResponse(new InputError("invalid-amount", "no")).status, 400);
  assert.equal(errorResponse(new SyntaxError("Unexpected token")).body.reason, "invalid-json");
  const log = console.error;
  console.error = () => {};
  try {
    const internal = errorResponse(new Error("secret detail"));
    assert.equal(internal.status, 500);
    assert.ok(!JSON.stringify(internal.body).includes("secret detail"));
  } finally {
    console.error = log;
  }
});
