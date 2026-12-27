import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AxisApiClient, AxisContractClient } from "@axis-markets/client";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { previewBuy, previewOrders, previewWithEviction } from "./backing.mjs";

const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const root = path.dirname(fileURLToPath(import.meta.url));
const deployment = JSON.parse(await readFile(path.join(root, "..", "deployments.json"), "utf8"));
const api = new AxisApiClient(deployment.axisApi);
const server = new rpc.Server(deployment.rpcUrl);
const reader = new AxisContractClient({
  rpcUrl: deployment.rpcUrl,
  contractId: deployment.axis,
  networkPassphrase: Networks.TESTNET,
});

const ERRORS = {
  1: "invalid-amount",
  2: "empty-orders",
  3: "duplicate-order",
  4: "too-many-orders",
  5: "missing",
  6: "wrong-pair",
  7: "worse-price",
  8: "unbacked",
  9: "cannot-fill",
  10: "below-minimum",
  11: "remainder-left",
  12: "expired",
  13: "too-many-hops",
};

async function liveAxis() {
  const res = await fetch(`${deployment.axisApi}/contract`);
  if (!res.ok) throw new Error(`AXIS lookup failed: ${res.status}`);
  const body = await res.json();
  if (body.address !== deployment.axis) {
    throw new Error(`Live AXIS id ${body.address} differs from the pinned id`);
  }
  if (body.frozen) throw new Error("AXIS testnet is frozen");
  return body;
}

async function tokenView(contractId, method, args) {
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

async function makerFunds(owner) {
  const balance = await tokenView(deployment.usdc, "balance", [new Address(owner).toScVal()]);
  const allowance = await tokenView(deployment.usdc, "allowance", [
    new Address(owner).toScVal(),
    new Address(deployment.axis).toScVal(),
  ]);
  return { balance: BigInt(balance), allowance: BigInt(allowance) };
}

function directPath(quote) {
  if (quote.status !== "success") {
    return { ok: false, reason: "quote-failed", detail: quote.error ?? quote.status };
  }
  const direct = quote.paths.find((item) => item.path?.length === 1 && item.path[0].buying === deployment.usdc);
  if (!direct) return { ok: false, reason: "quote-failed", detail: "No direct USDC/XLM path" };
  return { ok: true, path: direct };
}

async function quoteSell(amount) {
  const quote = await api.quoteSell({
    sellingAsset: "XLM",
    buyingAsset: `USDC:${deployment.usdcIssuer}`,
    amount: amount.toString(),
    direct: true,
  });
  return directPath(quote);
}

async function quoteBuy(amount) {
  const quote = await api.quoteBuy({
    sellingAsset: "XLM",
    buyingAsset: `USDC:${deployment.usdcIssuer}`,
    amount: amount.toString(),
    direct: true,
  });
  return directPath(quote);
}

function modeOf(body) {
  return body.mode === "invoice" ? "invoice" : "sell";
}

function shouldEvict(body) {
  return body.evict !== false;
}

async function listedOrders(ids) {
  if (ids.length === 0) return { ok: false, reason: "quote-failed", detail: "Quote listed no orders" };
  if (ids.length > 20) return { ok: false, reason: "too-many-orders" };

  const orders = [];
  const balances = new Map();
  for (const id of ids) {
    const order = await reader.order(id);
    if (!order) {
      orders.push({ id: id.toString(), missing: true });
      continue;
    }
    if (order.selling !== deployment.usdc || order.buying !== deployment.xlm) {
      orders.push({
        id: id.toString(),
        owner: order.owner,
        amount: BigInt(order.amount),
        price: BigInt(order.price),
        wrongPair: true,
      });
      continue;
    }
    if (!balances.has(order.owner)) balances.set(order.owner, await makerFunds(order.owner));
    orders.push({
      id: id.toString(),
      owner: order.owner,
      amount: BigInt(order.amount),
      price: BigInt(order.price),
      expires: BigInt(order.expires ?? 0),
    });
  }
  return { ok: true, orders, balances };
}

function inspectListed(order) {
  if (order.missing) return { ok: false, reason: "missing", orderId: order.id };
  if (order.wrongPair) return { ok: false, reason: "wrong-pair", orderId: order.id };
  return null;
}

export async function preview(body) {
  const mode = modeOf(body);
  await liveAxis();

  let ids;
  if (Array.isArray(body.orderIds) && body.orderIds.length > 0) {
    ids = body.orderIds.map((id) => BigInt(id));
  } else if (mode === "invoice") {
    const exactUsdc = BigInt(body.exactUsdc);
    if (exactUsdc <= 0n) return { ok: false, reason: "invalid-amount" };
    const quoted = await quoteBuy(exactUsdc);
    if (!quoted.ok) return quoted;
    ids = quoted.path.path[0].orders.map((id) => BigInt(id));
  } else {
    const sellXlm = BigInt(body.sellXlm);
    if (sellXlm <= 0n) return { ok: false, reason: "invalid-amount" };
    const quoted = await quoteSell(sellXlm);
    if (!quoted.ok) return quoted;
    ids = quoted.path.path[0].orders.map((id) => BigInt(id));
  }

  const listed = await listedOrders(ids);
  if (!listed.ok) return listed;

  const evict = shouldEvict(body);
  if (mode === "invoice") {
    const exactUsdc = BigInt(body.exactUsdc);
    const maxXlm = BigInt(body.maxXlm);
    if (exactUsdc <= 0n || maxXlm <= 0n) return { ok: false, reason: "invalid-amount" };
    return previewWithEviction((orders) => {
      for (const order of orders) {
        const bad = inspectListed(order);
        if (bad) return bad;
      }
      return previewBuy({
        orders,
        exactUsdc,
        maxXlm,
        axisId: deployment.axis,
        balances: listed.balances,
      });
    }, listed.orders, evict);
  }

  const sellXlm = BigInt(body.sellXlm);
  const minUsdc = BigInt(body.minUsdc);
  if (sellXlm <= 0n || minUsdc <= 0n) return { ok: false, reason: "invalid-amount" };
  return previewWithEviction((orders) => {
    for (const order of orders) {
      const bad = inspectListed(order);
      if (bad) return bad;
    }
    return previewOrders({
      orders,
      sellXlm,
      minUsdc,
      axisId: deployment.axis,
      balances: listed.balances,
    });
  }, listed.orders, evict);
}

function decodeDiagnostic(item) {
  if (!item) return null;
  if (typeof item === "string") {
    try {
      return xdr.DiagnosticEvent.fromXDR(item, "base64");
    } catch {
      return null;
    }
  }
  if (item.event) return item;
  return null;
}

function refuseFields(data) {
  if (Array.isArray(data) && data.length >= 2) {
    return { orderId: data[0], code: Number(data[1]) };
  }
  if (data && typeof data === "object") {
    const orderId = data.order_id ?? data.orderId;
    if (orderId !== undefined && orderId !== null) {
      return { orderId, code: Number(data.code) };
    }
  }
  return null;
}

function refuseFromEvents(events) {
  for (const item of events ?? []) {
    const parsed = decodeDiagnostic(item);
    if (!parsed) continue;
    const event = parsed.event ?? parsed;
    const body = event.body?.v0;
    if (!body?.topics?.length) continue;
    let topics;
    try {
      topics = body.topics.map((topic) => scValToNative(topic));
    } catch {
      continue;
    }
    if (topics[0] !== "refuse") continue;
    let data;
    try {
      data = scValToNative(body.data);
    } catch {
      continue;
    }
    const fields = refuseFields(data);
    if (!fields) continue;
    return {
      hop: Number(topics[1] ?? 0),
      index: Number(topics[2] ?? 0),
      orderId: fields.orderId.toString(),
      code: fields.code,
    };
  }
  return null;
}

function refusalFromSimulation(sim) {
  const text = sim.error ?? "";
  const events = JSON.stringify(sim.events ?? []);
  const named = refuseFromEvents(sim.events);
  const namedByBacked =
    Boolean(named) ||
    events.includes(`"symbol":"take"`) ||
    events.includes(`"symbol":"take_exact_in"`) ||
    events.includes(`"symbol":"pay_exact_out"`);
  const codeMatch = text.match(/Error\(Contract, #(\d+)\)/);
  const code = codeMatch ? Number(codeMatch[1]) : null;
  const fromBacked = namedByBacked && code !== null && ERRORS[code] && !events.includes("transfer_from");
  return {
    ok: false,
    reason: fromBacked ? ERRORS[code] : "simulation-failed",
    orderId: named?.orderId ?? null,
    detail: text,
  };
}

function contractError(tx) {
  const text = JSON.stringify(tx.diagnosticEventsXdr ?? []);
  const match = text.match(/"contract":(\d+)/);
  return match ? Number(match[1]) : null;
}

export async function takeResult(body) {
  if (!body.hash) return { ok: false, reason: "invalid-amount", detail: "hash is required" };
  const tx = await server.getTransaction(body.hash);
  if (tx.status === "NOT_FOUND") return { ok: false, status: "NOT_FOUND" };
  if (tx.status === "SUCCESS") {
    const value = scValToNative(tx.returnValue);
    return {
      ok: true,
      status: "SUCCESS",
      sold: value[0].toString(),
      bought: value[1].toString(),
    };
  }
  const named = refuseFromEvents(tx.diagnosticEventsXdr);
  const orderId = named?.orderId ?? null;
  const reason = ERRORS[named?.code ?? contractError(tx)] ?? "refused";
  return { ok: false, status: "FAILED", reason, orderId, hop: named?.hop ?? null, index: named?.index ?? null };
}

function callArgs(body, checked, liveUntil) {
  const ids = nativeToScVal(
    checked.orders.map((order) => BigInt(order.id)),
    { type: "u128" },
  );
  if (modeOf(body) === "invoice") {
    return {
      method: "pay_exact_out",
      args: [
        new Address(body.trader).toScVal(),
        new Address(deployment.xlm).toScVal(),
        new Address(deployment.usdc).toScVal(),
        nativeToScVal(BigInt(body.exactUsdc), { type: "i128" }),
        nativeToScVal(BigInt(body.maxXlm), { type: "i128" }),
        ids,
        nativeToScVal(liveUntil, { type: "u32" }),
      ],
    };
  }
  return {
    method: "take",
    args: [
      new Address(body.trader).toScVal(),
      nativeToScVal(BigInt(body.sellXlm), { type: "i128" }),
      nativeToScVal(BigInt(body.minUsdc), { type: "i128" }),
      ids,
      nativeToScVal(liveUntil, { type: "u32" }),
    ],
  };
}

export async function prepare(body) {
  if (!body.trader) return { ok: false, reason: "invalid-amount", detail: "trader is required" };
  const checked = await preview(body);
  if (!checked.ok) return checked;

  const source = await server.getAccount(body.trader);
  const { sequence } = await server.getLatestLedger();
  const liveUntil = sequence + 1_000;
  const contract = new Contract(deployment.backed);
  const call = callArgs(body, checked, liveUntil);
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(call.method, ...call.args))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    return refusalFromSimulation(sim);
  }

  const prepared = rpc.assembleTransaction(tx, sim).build();
  const auth = (sim.result?.auth ?? []).map((entry) =>
    (typeof entry.toXDR === "function" ? entry : xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64")).toXDR("base64"),
  );
  return {
    ok: true,
    xdr: prepared.toXDR(),
    auth,
    networkPassphrase: Networks.TESTNET,
    preview: checked,
  };
}

export async function health() {
  const live = await liveAxis();
  return {
    network: "testnet",
    backed: deployment.backed,
    axis: deployment.axis,
    usdc: deployment.usdc,
    xlm: deployment.xlm,
    frozen: live.frozen,
    staleWalletGuideAxis: deployment.staleWalletGuideAxis,
    rpcUrl: deployment.rpcUrl,
  };
}

export function encodeJson(body) {
  return JSON.stringify(body, (_, value) => (typeof value === "bigint" ? value.toString() : value));
}

export async function readFreighter() {
  const file = path.join(root, "..", "node_modules", "@stellar", "freighter-api", "build", "index.min.js");
  return readFile(file);
}
