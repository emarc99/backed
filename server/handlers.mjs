// Payment API: quote on AXIS, simulate pay_invoice, hand the unsigned transaction to the wallet.
// The server holds no keys.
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
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  InputError,
  MAX_ORDERS,
  contractCode,
  errorReason,
  parseAddress,
  parseInvoiceId,
  parseOrderIds,
  parseStroops,
  suggestedMaxXlm,
} from "./payments.mjs";

const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const SPARE_ORDERS = 2;
// A bid, not the price paid. The 100-stroop minimum can be left out of busy testnet ledgers.
const MAX_INCLUSION_FEE = "10000";
const root = path.dirname(fileURLToPath(import.meta.url));
export const deployment = JSON.parse(await readFile(path.join(root, "..", "deployments.json"), "utf8"));
const serverRpcUrl = process.env.RPC_URL?.trim() || deployment.rpcUrl;
const api = new AxisApiClient(deployment.axisApi);
const server = new rpc.Server(serverRpcUrl);
const reader = new AxisContractClient({
  rpcUrl: serverRpcUrl,
  contractId: deployment.axis,
  networkPassphrase: Networks.TESTNET,
});

function isBusyRpc(error) {
  const message = String(error?.message ?? error ?? "");
  return /preflight|queue|too busy|rate limit|429|502|503|504/i.test(message);
}

async function simulateWithRetry(tx, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      const sim = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationError(sim) || !isBusyRpc(sim.error) || i === attempts - 1) {
        return sim;
      }
    } catch (error) {
      if (!isBusyRpc(error) || i === attempts - 1) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * (i + 1)));
  }
}

const address = (value) => new Address(value).toScVal();
const i128 = (value) => nativeToScVal(value, { type: "i128" });
const text = (value) => nativeToScVal(value, { type: "string" });

async function simulateView(contractId, method, args) {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  return simulateWithRetry(tx);
}

/** The on-chain receipt for a merchant's invoice, or null. */
export async function invoiceRecord(merchant, invoiceId) {
  const sim = await simulateView(deployment.backed, "invoice", [address(merchant), text(invoiceId)]);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const record = scValToNative(sim.result.retval);
  if (!record) return null;
  return {
    payer: record.payer,
    usdc: record.usdc_amount.toString(),
    xlm: record.xlm_spent.toString(),
    ledger: Number(record.ledger),
    paidAt: Number(record.paid_at),
  };
}

async function merchantCanReceive(merchant) {
  const sim = await simulateView(deployment.usdc, "authorized", [address(merchant)]);
  return !rpc.Api.isSimulationError(sim) && scValToNative(sim.result.retval) === true;
}

function readEvents(events) {
  const parsed = [];
  for (const item of events ?? []) {
    const diagnostic = typeof item === "string" ? xdr.DiagnosticEvent.fromXDR(item, "base64") : item;
    const event = diagnostic.event;
    const body = event.body.value ?? event.body.v0;
    let topics;
    let data;
    try {
      topics = body.topics.map((topic) => scValToNative(topic));
      data = scValToNative(body.data);
    } catch {
      continue;
    }
    const id = event.contractId;
    parsed.push({
      contractId: id ? StrKey.encodeContract(Buffer.from(id.value ?? id)) : null,
      topics,
      data,
    });
  }
  return parsed;
}

/** What AXIS reported: the orders it filled (and their makers) and the ones it skipped. */
export function axisOutcome(events) {
  const fromAxis = readEvents(events).filter((event) => event.contractId === deployment.axis);
  const fills = fromAxis
    .filter((event) => event.topics[0] === "trade")
    .map(({ data: [order, , maker, xlm, usdc] }) => ({
      id: String(order),
      maker,
      xlm: String(xlm),
      usdc: String(usdc),
    }));
  const skipped = fromAxis.filter((event) => event.topics[0] === "skip").map((event) => String(event.data));
  return { fills, skipped };
}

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

async function simulatePayment({ payer, merchant, invoiceId, usdc, maxXlm, orderIds }) {
  let source;
  try {
    source = await server.getAccount(payer);
  } catch {
    return { ok: false, reason: "account-not-funded", fills: [], skipped: [] };
  }
  const tx = new TransactionBuilder(source, { fee: MAX_INCLUSION_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(
      new Contract(deployment.backed).call(
        "pay_invoice",
        address(payer),
        address(merchant),
        text(invoiceId),
        i128(usdc),
        i128(maxXlm),
        nativeToScVal(orderIds, { type: "u128" }),
      ),
    )
    .setTimeout(300)
    .build();
  const sim = await simulateWithRetry(tx);
  if (rpc.Api.isSimulationError(sim)) {
    return { ok: false, reason: errorReason(contractCode(sim.error)), ...axisOutcome(sim.events) };
  }
  const receipt = scValToNative(sim.result.retval);
  return { ok: true, tx, sim, xlmSpent: receipt.xlm_spent.toString(), ...axisOutcome(sim.events) };
}

/** AXIS's direct XLM route to an exact USDC amount, or the reason there is none. */
async function quoteExact(usdc) {
  const quote = await api.quoteBuy({
    sellingAsset: "XLM",
    buyingAsset: `USDC:${deployment.usdcIssuer}`,
    amount: usdc.toString(),
    direct: true,
  });
  const route =
    quote.status === "success"
      ? quote.paths?.find((item) => item.path?.length === 1 && item.path[0].buying === deployment.usdc)
      : null;
  return route
    ? { orders: route.path[0].orders.map(String), xlm: BigInt(route.sold) }
    : { error: quote.error ?? quote.status };
}

function describeOrders(orderIds, known, outcome) {
  return orderIds.map((id) => {
    const fill = outcome.fills.find((item) => item.id === id);
    if (fill) return { id, maker: fill.maker, usdc: fill.usdc, status: "fills" };
    const status = outcome.skipped.includes(id) ? "skipped" : "spare";
    return { id, maker: known.get(id)?.owner ?? null, usdc: null, status };
  });
}

export async function preview(body) {
  const merchant = parseAddress(body.merchant, "merchant");
  const invoiceId = parseInvoiceId(body.invoiceId);
  const usdc = parseStroops(body.usdc, "usdc");
  const payer = body.payer ? parseAddress(body.payer, "payer") : null;
  const requestedMax = body.maxXlm ? parseStroops(body.maxXlm, "maxXlm") : null;

  await liveAxis();
  const paid = await invoiceRecord(merchant, invoiceId);
  if (paid) return { ok: false, reason: "already-paid", receipt: paid };
  if (!(await merchantCanReceive(merchant))) return { ok: false, reason: "merchant-cannot-receive" };

  const [quoted, wider] = await Promise.all([quoteExact(usdc), quoteExact(usdc * 2n)]);
  if (quoted.error) return { ok: false, reason: "quote-failed", detail: quoted.error };
  // A few orders from a quote for twice the amount cover one that dies before the payment.
  const spares = (wider.orders ?? []).filter((id) => !quoted.orders.includes(id)).slice(0, SPARE_ORDERS);
  const orderIds = [...quoted.orders, ...spares].slice(0, MAX_ORDERS);
  const known = new Map(await Promise.all(orderIds.map(async (id) => [id, await reader.order(BigInt(id))])));
  const prices = [...known.values()].filter(Boolean).map((order) => BigInt(order.price));
  const maxXlm = requestedMax ?? suggestedMaxXlm(quoted.xlm, usdc, prices);

  // Simulate as the connected wallet, or as a funded test account when there is none yet.
  const simulatedAs = payer && StrKey.isValidEd25519PublicKey(payer) ? payer : deployment.simulator;
  const outcome = await simulatePayment({
    payer: simulatedAs,
    merchant,
    invoiceId,
    usdc,
    maxXlm,
    orderIds: orderIds.map((id) => BigInt(id)),
  });
  return {
    ok: outcome.ok,
    reason: outcome.reason,
    quotedXlm: quoted.xlm.toString(),
    maxXlm: maxXlm.toString(),
    xlmSpent: outcome.xlmSpent,
    simulatedAsPayer: simulatedAs === payer,
    orderIds,
    orders: describeOrders(orderIds, known, outcome),
  };
}

/** Builds the unsigned pay_invoice transaction for the exact orders the preview showed. */
export async function prepare(body) {
  const payer = parseAddress(body.payer, "payer");
  if (!StrKey.isValidEd25519PublicKey(payer)) {
    throw new InputError("invalid-address", "Freighter signs for G... accounts. Contract wallets sign their own authorization.");
  }
  const request = {
    payer,
    merchant: parseAddress(body.merchant, "merchant"),
    invoiceId: parseInvoiceId(body.invoiceId),
    usdc: parseStroops(body.usdc, "usdc"),
    maxXlm: parseStroops(body.maxXlm, "maxXlm"),
    orderIds: parseOrderIds(body.orderIds),
  };
  await liveAxis();
  const outcome = await simulatePayment(request);
  if (!outcome.ok) return { ok: false, reason: outcome.reason, skipped: outcome.skipped };
  return {
    ok: true,
    xdr: rpc.assembleTransaction(outcome.tx, outcome.sim).build().toXDR(),
    networkPassphrase: Networks.TESTNET,
    xlmSpent: outcome.xlmSpent,
    fills: outcome.fills,
    skipped: outcome.skipped,
  };
}

export async function result(body) {
  if (typeof body.hash !== "string" || !/^[0-9a-f]{64}$/i.test(body.hash)) {
    throw new InputError("invalid-hash", "hash must be 64 hex characters.");
  }
  const tx = await server.getTransaction(body.hash);
  if (tx.status === "NOT_FOUND") return { ok: false, status: "NOT_FOUND" };
  if (tx.status === "SUCCESS") {
    const receipt = tx.returnValue ? scValToNative(tx.returnValue) : null;
    if (!receipt?.usdc_amount) return { ok: false, status: "SUCCESS", reason: "not-a-payment" };
    return {
      ok: true,
      status: "SUCCESS",
      usdc: receipt.usdc_amount.toString(),
      xlm: receipt.xlm_spent.toString(),
      skipped: axisOutcome(tx.diagnosticEventsXdr).skipped,
    };
  }
  const failure = readEvents(tx.diagnosticEventsXdr).find(
    (event) => event.topics[0] === "error" && event.topics[1]?.code !== undefined,
  );
  return { ok: false, status: "FAILED", reason: errorReason(failure ? Number(failure.topics[1].code) : null) };
}

/** The payment's transaction hash, while the RPC still keeps the event. */
async function paymentHash(merchant, invoiceId, ledger) {
  try {
    const response = await server.getEvents({
      startLedger: ledger,
      filters: [
        {
          type: "contract",
          contractIds: [deployment.backed],
          topics: [[xdr.ScVal.scvSymbol("invoice_paid").toXDR("base64"), address(merchant).toXDR("base64")]],
        },
      ],
      limit: 100,
    });
    const event = response.events.find((item) => scValToNative(item.value).invoice_id === invoiceId);
    return event?.txHash ?? null;
  } catch {
    return null;
  }
}

export async function invoiceStatus(query) {
  const merchant = parseAddress(query.merchant, "merchant");
  const invoiceId = parseInvoiceId(query.invoice);
  const receipt = await invoiceRecord(merchant, invoiceId);
  if (!receipt) return { ok: true, paid: false, canReceive: await merchantCanReceive(merchant) };
  return { ok: true, paid: true, receipt, hash: await paymentHash(merchant, invoiceId, receipt.ledger) };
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
