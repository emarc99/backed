const PRECISION = 10n ** 18n;

export function limitPrice(sellXlm, minUsdc) {
  const price = (minUsdc * PRECISION + sellXlm - 1n) / sellXlm;
  return price < 100n ? 100n : price;
}

export function fillSell(left, amount, price) {
  const cost = (amount * price + PRECISION - 1n) / PRECISION;
  if (left >= cost) return { sold: cost, bought: amount };
  const bought = (left * PRECISION) / price;
  const sold = (bought * price + PRECISION - 1n) / PRECISION;
  return { sold, bought };
}

export function isDust(amount, price) {
  return price > 0n && (amount * PRECISION) / price === 0n;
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
    const funds = balances.get(order.owner);
    if (!funds || funds.balance < need || funds.allowance < need) {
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
    limit: limit.toString(),
    expectedUsdc: boughtTotal.toString(),
    leftoverXlm: left.toString(),
    orders: accepted,
    axisId,
  };
}
