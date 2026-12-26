import { readFile } from "node:fs/promises";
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

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const deployment = JSON.parse(await readFile(path.join(root, "deployments.json"), "utf8"));
const api = new AxisApiClient(deployment.axisApi);
const chain = new rpc.Server(deployment.rpcUrl);
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

async function tokenView(contractId, method, args) {
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await chain.simulateTransaction(tx);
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

async function listOrders() {
  const orders = [];
  let cursor;
  for (let page = 0; page < 40; page += 1) {
    const batch = await api.getOrders({
      asset: deployment.usdc,
      cursor,
      limit: 100,
    });
    const rows = Array.isArray(batch) ? batch : batch.orders ?? [];
    if (rows.length === 0) break;
    orders.push(...rows);
    const next = rows[rows.length - 1]?.cursor;
    if (!next || next === cursor || rows.length < 100) break;
    cursor = next;
  }
  return orders;
}

function display(value) {
  const text = (Number(value) / 1e7).toFixed(7);
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

function createdMs(created) {
  const stamp = created.includes("T") ? created : `${created.replace(" ", "T")}Z`;
  return Date.parse(stamp);
}

async function creationTx(owner, created, orderId) {
  const target = createdMs(created);
  if (!Number.isFinite(target)) return null;
  let url = `${deployment.horizonUrl}/accounts/${owner}/transactions?order=desc&limit=200`;
  for (let page = 0; page < 8 && url; page += 1) {
    const body = await fetch(url).then((res) => res.json());
    const records = body._embedded?.records ?? [];
    for (const tx of records) {
      if (Math.abs(Date.parse(tx.created_at) - target) > 2000) continue;
      const result = await chain.getTransaction(tx.hash);
      if (!result.returnValue) continue;
      const returned = scValToNative(result.returnValue);
      const text = JSON.stringify(returned, (_, value) => (typeof value === "bigint" ? value.toString() : value));
      if (text.includes(String(orderId))) return tx.hash;
    }
    const oldest = records.at(-1);
    if (!oldest || Date.parse(oldest.created_at) < target - 2000) break;
    url = body._links?.next?.href ?? null;
  }
  return null;
}

export async function measureBook() {
  const listed = (await listOrders()).filter(
    (order) =>
      order.status === "ACTIVE" &&
      order.selling === deployment.usdc &&
      order.buying === deployment.xlm,
  );

  const funds = new Map();
  for (const order of listed) {
    if (!funds.has(order.owner)) funds.set(order.owner, await makerFunds(order.owner));
  }

  const byOwner = new Map();
  for (const order of listed) {
    const group = byOwner.get(order.owner) ?? [];
    group.push(order);
    byOwner.set(order.owner, group);
  }

  let ordersLargerThanCover = 0;
  let shortMakers = 0;
  let advertised = 0n;
  let payable = 0n;
  let example = null;

  for (const [owner, orders] of byOwner) {
    const wallet = funds.get(owner);
    const cover = wallet.balance < wallet.allowance ? wallet.balance : wallet.allowance;
    let listedUsdc = 0n;
    for (const order of orders) {
      const amount = BigInt(order.amount);
      listedUsdc += amount;
      advertised += amount;
      if (amount > cover) {
        ordersLargerThanCover += 1;
        if (!example || amount > BigInt(example.listed)) {
          example = {
            orderId: String(order.id),
            owner,
            created: order.created ?? null,
            listed: amount.toString(),
            listedDisplay: display(amount),
            balance: wallet.balance.toString(),
            balanceDisplay: display(wallet.balance),
            allowance: wallet.allowance.toString(),
            allowanceDisplay: display(wallet.allowance),
          };
        }
      }
    }
    payable += listedUsdc < cover ? listedUsdc : cover;
    if (listedUsdc > cover) shortMakers += 1;
  }

  const quote = await api.quoteSell({
    sellingAsset: "XLM",
    buyingAsset: `USDC:${deployment.usdcIssuer}`,
    amount: "12900000",
    direct: true,
  });
  const direct = quote.paths?.find((item) => item.path?.length === 1);
  const bought = direct?.bought ?? direct?.buyingAmount ?? null;

  return {
    measuredAt: new Date().toISOString(),
    market: "USDC/XLM",
    listedOrders: listed.length,
    makers: byOwner.size,
    ordersLargerThanMakerCover: ordersLargerThanCover,
    makersWhoseListedUsdcExceedsCover: shortMakers,
    advertisedUsdc: advertised.toString(),
    payableUsdc: payable.toString(),
    advertisedUsdcDisplay: display(advertised),
    payableUsdcDisplay: display(payable),
    quote129: bought ? String(bought) : null,
    quote129Display: bought ? display(bought) : null,
    contractTests: 17,
    example: example
      ? {
          ...example,
          txHash: await creationTx(example.owner, example.created, example.orderId),
        }
      : null,
  };
}
