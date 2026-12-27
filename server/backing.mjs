const PRECISION = 10n ** 18n;

export function limitPrice(sellXlm, minUsdc) {
  const price = (minUsdc * PRECISION + sellXlm - 1n) / sellXlm;
  return price < 100n ? 100n : price;
}

export function limitPriceBuy(maxIn, exactOut) {
  return (maxIn * PRECISION + exactOut - 1n) / exactOut;
}

export function fillSell(left, amount, price) {
  const cost = (amount * price + PRECISION - 1n) / PRECISION;
  if (left >= cost) return { sold: cost, bought: amount };
  const bought = (left * PRECISION) / price;
  const sold = (bought * price + PRECISION - 1n) / PRECISION;
  return { sold, bought };
}

export function fillBuy(need, amount, price, leftIn) {
  const take = amount < need ? amount : need;
  const cost = (take * price + PRECISION - 1n) / PRECISION;
  if (cost <= leftIn) return { sold: cost, bought: take };
  const bought = (leftIn * PRECISION) / price;
  const sold = (bought * price + PRECISION - 1n) / PRECISION;
  return { sold, bought };
}

export function isDust(amount, price) {
  return price > 0n && (amount * PRECISION) / price === 0n;
}

function fundsCover(balances, owner, need) {
  const funds = balances.get(owner);
  return Boolean(funds) && funds.balance >= need && funds.allowance >= need;
}

export function previewOrders({ orders, sellXlm, minUsdc, axisId, balances }) {
  const limit = limitPrice(sellXlm, minUsdc);
  const threshold = (PRECISION * PRECISION) / limit;
  const claimed = new Map();
  let left = sellXlm;
  let boughtTotal = 0n;
  let highest = 0n;
  const accepted = [];

  for (const order of orders) {
    if (!order) {
      return { ok: false, reason: "missing", orderId: order?.id ?? null };
    }
    if (order.price > threshold) {
      return { ok: false, reason: "worse-price", orderId: order.id };
    }
    const fill = fillSell(left, order.amount, order.price);
    if (fill.bought === 0n || fill.sold === 0n) {
      return { ok: false, reason: "cannot-fill", orderId: order.id };
    }
    const already = claimed.get(order.owner) ?? 0n;
    const need = already + fill.bought;
    if (!fundsCover(balances, order.owner, need)) {
      return { ok: false, reason: "unbacked", orderId: order.id };
    }
    claimed.set(order.owner, need);
    left -= fill.sold;
    boughtTotal += fill.bought;
    if (order.price > highest) highest = order.price;
    accepted.push({
      id: order.id,
      owner: order.owner,
      amount: order.amount.toString(),
      price: order.price.toString(),
      bought: fill.bought.toString(),
    });
    if (left === 0n) break;
  }

  if (left > 0n && !isDust(left, highest)) {
    const last = orders[orders.length - 1];
    return { ok: false, reason: "cannot-fill", orderId: last?.id ?? null };
  }
  if (boughtTotal < minUsdc) {
    return { ok: false, reason: "below-minimum", orderId: null };
  }
  return {
    ok: true,
    mode: "sell",
    limit: limit.toString(),
    expectedUsdc: boughtTotal.toString(),
    leftoverXlm: left.toString(),
    sold: (sellXlm - left).toString(),
    bought: boughtTotal.toString(),
    orders: accepted,
    axisId,
  };
}

export function previewBuy({ orders, exactUsdc, maxXlm, axisId, balances }) {
  const limit = limitPriceBuy(maxXlm, exactUsdc);
  const claimed = new Map();
  let need = exactUsdc;
  let leftIn = maxXlm;
  let soldTotal = 0n;
  let boughtTotal = 0n;
  const accepted = [];

  for (const order of orders) {
    if (!order) {
      return { ok: false, reason: "missing", orderId: order?.id ?? null };
    }
    if (order.price > limit) {
      return { ok: false, reason: "worse-price", orderId: order.id };
    }
    const fill = fillBuy(need, order.amount, order.price, leftIn);
    if (fill.bought === 0n || fill.sold === 0n) {
      return { ok: false, reason: "cannot-fill", orderId: order.id };
    }
    const already = claimed.get(order.owner) ?? 0n;
    const claim = already + fill.bought;
    if (!fundsCover(balances, order.owner, claim)) {
      return { ok: false, reason: "unbacked", orderId: order.id };
    }
    claimed.set(order.owner, claim);
    need -= fill.bought;
    leftIn -= fill.sold;
    soldTotal += fill.sold;
    boughtTotal += fill.bought;
    accepted.push({
      id: order.id,
      owner: order.owner,
      amount: order.amount.toString(),
      price: order.price.toString(),
      bought: fill.bought.toString(),
    });
    if (need === 0n) break;
  }

  if (need > 0n) {
    const last = orders[orders.length - 1];
    return { ok: false, reason: "cannot-fill", orderId: last?.id ?? null };
  }
  if (soldTotal > maxXlm || boughtTotal !== exactUsdc) {
    return { ok: false, reason: "below-minimum", orderId: null };
  }
  return {
    ok: true,
    mode: "invoice",
    limit: limit.toString(),
    expectedXlm: soldTotal.toString(),
    expectedUsdc: boughtTotal.toString(),
    sold: soldTotal.toString(),
    bought: boughtTotal.toString(),
    orders: accepted,
    axisId,
  };
}

const EVICTABLE = new Set([
  "missing",
  "wrong-pair",
  "unbacked",
  "expired",
  "duplicate-order",
]);

export function inspectListed(orders, now) {
  const seen = new Set();
  for (const order of orders) {
    if (order.missing) return { ok: false, reason: "missing", orderId: order.id };
    if (order.wrongPair) return { ok: false, reason: "wrong-pair", orderId: order.id };
    const expires = BigInt(order.expires ?? 0);
    if (expires > 0n && expires <= now) {
      return { ok: false, reason: "expired", orderId: order.id };
    }
    if (seen.has(order.id)) return { ok: false, reason: "duplicate-order", orderId: order.id };
    seen.add(order.id);
  }
  return null;
}

export function previewWithEviction(run, orders, evict) {
  let current = orders;
  const evicted = [];
  for (;;) {
    const result = run(current);
    if (result.ok) return { ...result, evicted };
    if (!evict || !result.orderId || !EVICTABLE.has(result.reason)) {
      return { ...result, evicted };
    }
    const at = current.findIndex((order) => order.id === result.orderId);
    if (at === -1 || current.length === 1) {
      return { ...result, evicted };
    }
    const next = current.slice();
    next.splice(at, 1);
    evicted.push(result.orderId);
    current = next;
  }
}
