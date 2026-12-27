import assert from "node:assert/strict";
import test from "node:test";
import { inspectListed, previewOrders, previewWithEviction } from "./backing.mjs";

const NOW = 1_700_000_000n;
const PRICE = 4_000_000_000_000_000_000n;

function order(id, extra = {}) {
  return {
    id,
    owner: extra.owner ?? "GMAKER",
    amount: extra.amount ?? 10_000_000n,
    price: extra.price ?? PRICE,
    expires: extra.expires ?? 0n,
    missing: extra.missing,
    wrongPair: extra.wrongPair,
  };
}

test("inspectListed names an expired order", () => {
  const bad = inspectListed([order("1", { expires: NOW })], NOW);
  assert.deepEqual(bad, { ok: false, reason: "expired", orderId: "1" });
});

test("inspectListed names a repeated order id", () => {
  const bad = inspectListed([order("7"), order("7")], NOW);
  assert.deepEqual(bad, { ok: false, reason: "duplicate-order", orderId: "7" });
});

test("preview drops an expired order when the rest can still fill", () => {
  const balances = new Map([["GMAKER", { balance: 20_000_000n, allowance: 20_000_000n }]]);
  const result = previewWithEviction((orders) => {
    const bad = inspectListed(orders, NOW);
    if (bad) return bad;
    return previewOrders({
      orders,
      sellXlm: 40_000_000n,
      minUsdc: 10_000_000n,
      axisId: "AXIS",
      balances,
    });
  }, [order("1", { expires: NOW - 1n }), order("2")], true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.evicted, ["1"]);
  assert.equal(result.orders[0].id, "2");
});

test("preview drops one copy of a repeated order and keeps the first", () => {
  const balances = new Map([["GMAKER", { balance: 20_000_000n, allowance: 20_000_000n }]]);
  const result = previewWithEviction((orders) => {
    const bad = inspectListed(orders, NOW);
    if (bad) return bad;
    return previewOrders({
      orders,
      sellXlm: 40_000_000n,
      minUsdc: 10_000_000n,
      axisId: "AXIS",
      balances,
    });
  }, [order("7"), order("7")], true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.evicted, ["7"]);
  assert.equal(result.orders.length, 1);
  assert.equal(result.orders[0].id, "7");
});
