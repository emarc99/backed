import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AxisApiClient } from "@axis-markets/client";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const API = "https://api.axis.markets";
const RPC = "https://mainnet.sorobanrpc.com";
const AXIS = "CDEXKHTLZ24O7OIKNCUMA6I4KFINHOQQAHZ3RNYUH3THVKAFDLOGAXIS";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const MAKER = "GDQJ6ZIOEFMEB7P3FXOZ4OWJ2HLACVBHLW2DCJGVXEW56JNXJY3BEOHU";
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const api = new AxisApiClient(API);
const chain = new rpc.Server(RPC);

function display(value) {
  const text = (Number(value) / 1e7).toFixed(7);
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

function countBy(rows, keyFn) {
  const counts = {};
  for (const row of rows) {
    const key = keyFn(row);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function tokenView(contractId, method, args) {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.PUBLIC,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await chain.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

async function listOrders(asset) {
  const orders = [];
  let cursor;
  for (let page = 0; page < 40; page += 1) {
    const batch = await api.getOrders({ asset, cursor, limit: 100 });
    const rows = Array.isArray(batch) ? batch : batch.orders ?? [];
    if (rows.length === 0) break;
    orders.push(...rows);
    const next = rows[rows.length - 1]?.cursor;
    if (!next || next === cursor || rows.length < 100) break;
    cursor = next;
  }
  return orders.filter((order) => order.status === "ACTIVE");
}

async function symbolOf(contractId) {
  return String(await tokenView(contractId, "symbol", []));
}

export async function measureMainnet() {
  const failures = await fetch(`${API}/failures?limit=500`).then((res) => {
    if (!res.ok) throw new Error(`AXIS failures lookup failed: ${res.status}`);
    return res.json();
  });
  if (!Array.isArray(failures)) throw new Error("AXIS failures response was not a list");

  const stamps = failures.map((row) => row.timestamp).filter(Boolean).sort();
  const code709 = failures.filter((row) => row.error?.code === 709);
  const axisErrors = failures.filter((row) => row.error?.contract === AXIS);
  const resources = failures.filter((row) => row.reason === "resources");

  const contract = await fetch(`${API}/contract`).then((res) => {
    if (!res.ok) throw new Error(`AXIS contract lookup failed: ${res.status}`);
    return res.json();
  });
  if (contract.address !== AXIS) throw new Error(`Live AXIS id ${contract.address} differs from the pinned id`);

  const symbols = {};
  for (const market of contract.markets ?? []) {
    for (const id of [market.base, market.quote]) {
      if (!symbols[id]) symbols[id] = await symbolOf(id);
    }
  }

  const usdcOrders = await listOrders(USDC);
  const xlmOrders = await listOrders(XLM);
  const sellingUsdc = usdcOrders.filter((order) => order.owner === MAKER && order.selling === USDC);
  const sellingXlm = xlmOrders.filter((order) => order.owner === MAKER && order.selling === XLM);
  const pair = [...usdcOrders, ...xlmOrders].filter(
    (order) =>
      (order.selling === USDC && order.buying === XLM) || (order.selling === XLM && order.buying === USDC),
  );
  const uniquePair = [...new Map(pair.map((order) => [String(order.id), order])).values()];

  const listed = (rows) => rows.reduce((sum, order) => sum + BigInt(order.amount), 0n);
  const marketsOf = (rows) => [...new Set(rows.map((order) => symbols[order.buying] ?? order.buying))].sort();

  const usdcListed = listed(sellingUsdc);
  const xlmListed = listed(sellingXlm);
  const usdcBalance = BigInt(await tokenView(USDC, "balance", [new Address(MAKER).toScVal()]));
  const usdcAllowance = BigInt(
    await tokenView(USDC, "allowance", [new Address(MAKER).toScVal(), new Address(AXIS).toScVal()]),
  );
  const xlmBalance = BigInt(await tokenView(XLM, "balance", [new Address(MAKER).toScVal()]));
  const xlmAllowance = BigInt(
    await tokenView(XLM, "allowance", [new Address(MAKER).toScVal(), new Address(AXIS).toScVal()]),
  );

  const markets = (contract.markets ?? []).map((market) => ({
    base: symbols[market.base] ?? market.base,
    quote: symbols[market.quote] ?? market.quote,
    baseId: market.base,
    quoteId: market.quote,
  }));
  const usdcOnly = markets
    .filter((market) => market.quote === "USDC" || market.base === "USDC")
    .filter((market) => market.base !== "native" && market.quote !== "native")
    .map((market) => `${market.base}/${market.quote}`);

  return {
    measuredAt: new Date().toISOString(),
    ledger: (await chain.getLatestLedger()).sequence,
    axis: AXIS,
    failures: {
      source: `${API}/failures?limit=500`,
      count: failures.length,
      windowStart: stamps[0] ?? null,
      windowEnd: stamps.at(-1) ?? null,
      byReason: countBy(failures, (row) => row.reason ?? "unknown"),
      byCode: countBy(failures, (row) => (row.error?.code == null ? "none" : String(row.error.code))),
      byFn: countBy(failures, (row) => row.fn ?? "unknown"),
      code709: {
        count: code709.length,
        axisName: "NotFilled",
        byFnAndContract: countBy(code709, (row) => `${row.fn} ${row.error?.contract ?? "missing"}`),
        note: "AXIS uses 709 for NotFilled. That code does not name an unbacked maker. The failure record's contract field can be the outer contract that trapped.",
        sampleTx: code709[0]?.txHash ?? null,
      },
      resources: {
        count: resources.length,
        byFn: countBy(resources, (row) => row.fn ?? "unknown"),
        byResult: countBy(resources, (row) => row.result ?? "unknown"),
        note: "The API reason resources does not by itself prove an under-declared footprint.",
      },
      axisContractErrors: axisErrors.map((row) => ({
        txHash: row.txHash,
        timestamp: row.timestamp,
        fn: row.fn,
        code: row.error?.code ?? null,
        name: row.error?.name ?? null,
        orders: row.orders?.length ?? 0,
      })),
    },
    maker: {
      address: MAKER,
      usdc: {
        orders: sellingUsdc.length,
        markets: marketsOf(sellingUsdc),
        listed: usdcListed.toString(),
        listedDisplay: display(usdcListed),
        balance: usdcBalance.toString(),
        balanceDisplay: display(usdcBalance),
        allowance: usdcAllowance.toString(),
        allowanceDisplay: display(usdcAllowance),
        listedEqualsAllowance: usdcListed === usdcAllowance,
      },
      xlm: {
        orders: sellingXlm.length,
        markets: marketsOf(sellingXlm),
        listed: xlmListed.toString(),
        listedDisplay: display(xlmListed),
        balance: xlmBalance.toString(),
        balanceDisplay: display(xlmBalance),
        allowance: xlmAllowance.toString(),
        allowanceDisplay: display(xlmAllowance),
        listedEqualsAllowance: xlmListed === xlmAllowance,
      },
    },
    usdcXlm: {
      orders: uniquePair.length,
      makers: [...new Set(uniquePair.map((order) => order.owner))],
    },
    markets,
    usdcQuotedAgainst: usdcOnly,
  };
}

const report = await measureMainnet();
if (process.argv.includes("--write")) {
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web", "mainnet-audit.json");
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify(report, null, 2));
