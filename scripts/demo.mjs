import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPROVAL_TTL_LEDGERS,
  AxisApiClient,
  AxisContractClient,
  OrderKind,
} from "@axis-markets/client";
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const deployment = JSON.parse(readFileSync(path.join(root, "deployments.json"), "utf8"));
const envPath = path.join(root, ".env");
const backendUrl = process.env.BACKED_URL || "http://127.0.0.1:8787";
const horizon = new Horizon.Server(deployment.horizonUrl);
const server = new rpc.Server(deployment.rpcUrl);
const api = new AxisApiClient(deployment.axisApi);

const ORDER_USDC = 20_000_000n;
const TAKE_USDC = 10_000_000n;
const MAKER_PRICE = 4_300_000_000_000_000_000n;

function loadEnv() {
  if (!existsSync(envPath)) return {};
  const values = {};
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    values[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return values;
}

function saveEnv(values) {
  const body = [
    "# Generated on this machine by npm run demo. Do not commit .env.",
    `MAKER_SECRET=${values.MAKER_SECRET}`,
    `TAKER_SECRET=${values.TAKER_SECRET}`,
    `BACKED_URL=${values.BACKED_URL || backendUrl}`,
    "",
  ].join("\n");
  writeFileSync(envPath, body);
}

function signer(keypair) {
  return async (xdr, opts) => {
    const tx = TransactionBuilder.fromXDR(xdr, opts.networkPassphrase);
    tx.sign(keypair);
    return { signedTxXdr: tx.toXDR() };
  };
}

function clientFor(keypair) {
  return new AxisContractClient({
    publicKey: keypair.publicKey(),
    signTransaction: signer(keypair),
    rpcUrl: deployment.rpcUrl,
    contractId: deployment.axis,
    networkPassphrase: Networks.TESTNET,
  });
}

async function ensureAccount(keypair) {
  try {
    await horizon.loadAccount(keypair.publicKey());
  } catch {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
    if (!res.ok) throw new Error(`Friendbot failed for ${keypair.publicKey()}: ${res.status}`);
  }
}

async function hasUsdcTrust(publicKey) {
  const account = await horizon.loadAccount(publicKey);
  return account.balances.some(
    (balance) => balance.asset_code === "USDC" && balance.asset_issuer === deployment.usdcIssuer,
  );
}

async function addUsdcTrustline(keypair) {
  if (await hasUsdcTrust(keypair.publicKey())) return;
  const account = await horizon.loadAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", deployment.usdcIssuer) }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  await horizon.submitTransaction(tx);
}

async function usdcBalance(publicKey) {
  const account = await horizon.loadAccount(publicKey);
  const line = account.balances.find(
    (balance) => balance.asset_code === "USDC" && balance.asset_issuer === deployment.usdcIssuer,
  );
  if (!line) return 0n;
  return BigInt(Math.round(Number(line.balance) * 1e7));
}

async function balances(publicKey) {
  const account = await horizon.loadAccount(publicKey);
  const xlm = account.balances.find((balance) => balance.asset_type === "native");
  return {
    xlm: xlm?.balance ?? "0",
    usdc: (await usdcBalance(publicKey)).toString(),
  };
}

async function submitClassicOrSoroban(tx, keypair) {
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`Submit failed: ${sent.errorResult ?? sent.status}`);
  return waitFor(sent.hash);
}

async function waitFor(hash) {
  for (let i = 0; i < 30; i++) {
    const result = await server.getTransaction(hash);
    if (result.status === "SUCCESS" || result.status === "FAILED") return { hash, result };
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Transaction ${hash} was not confirmed`);
}

async function setUsdcAllowance(keypair, amount) {
  const source = await server.getAccount(keypair.publicKey());
  const { sequence } = await server.getLatestLedger();
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      new Contract(deployment.usdc).call(
        "approve",
        new Address(keypair.publicKey()).toScVal(),
        new Address(deployment.axis).toScVal(),
        nativeToScVal(amount, { type: "i128" }),
        nativeToScVal(sequence + APPROVAL_TTL_LEDGERS, { type: "u32" }),
      ),
    )
    .setTimeout(60)
    .build();
  const confirmed = await submitClassicOrSoroban(tx, keypair);
  if (confirmed.result.status !== "SUCCESS") {
    throw new Error(`USDC allowance update failed: ${confirmed.hash}`);
  }
}

async function quoteDirect(amount) {
  let last = null;
  for (let i = 0; i < 8; i++) {
    const quote = await api.quoteSell({
      sellingAsset: "XLM",
      buyingAsset: `USDC:${deployment.usdcIssuer}`,
      amount: amount.toString(),
      direct: true,
    });
    last = quote;
    if (quote.status === "success") {
      const direct = quote.paths.find((item) => item.path?.length === 1 && item.path[0].buying === deployment.usdc);
      if (direct) return direct;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`AXIS quote failed: ${last?.error ?? last?.status ?? "unknown"}. Check the AXIS demo app.`);
}

async function fundMaker(maker) {
  const held = await usdcBalance(maker.publicKey());
  if (held >= ORDER_USDC) return;
  const makerClient = clientFor(maker);
  await makerClient.requote(deployment.usdc, deployment.xlm);
  const need = ORDER_USDC - held;
  let fund = null;
  let fundAmount = 0n;
  for (const xlm of [8n, 5n, 4n, 2n, 1n]) {
    const amount = xlm * 10_000_000n;
    try {
      const quoted = await quoteDirect(amount);
      const bought = BigInt(quoted.bought ?? quoted.buyingAmount ?? 0);
      if (bought >= need) {
        fund = quoted;
        fundAmount = amount;
        break;
      }
    } catch {
      // A smaller sell can still quote when the book cannot fill a larger one.
    }
  }
  if (!fund) throw new Error("AXIS quote failed: Not enough liquidity on the DEX.. Check the AXIS demo app.");
  const { sequence } = await server.getLatestLedger();
  const [, bought] = await makerClient.sell({
    kind: OrderKind.Fill,
    trader: maker.publicKey(),
    amount: fundAmount,
    selling: deployment.xlm,
    buying: deployment.usdc,
    price: 100n,
    orders: fund.path[0].orders.map((id) => BigInt(id)),
    approve: { amount: fundAmount, liveUntil: sequence + APPROVAL_TTL_LEDGERS, asset: deployment.xlm },
  });
  if ((await usdcBalance(maker.publicKey())) < ORDER_USDC) {
    throw new Error(`Maker received only ${bought} USDC base units. Check the AXIS demo app.`);
  }
}

async function existingMakerOrder(maker) {
  const batch = await api.getOrders({ owner: maker.publicKey(), asset: deployment.usdc, limit: 100 });
  const rows = Array.isArray(batch) ? batch : batch.orders ?? [];
  const reader = clientFor(maker);
  for (const row of rows) {
    if (row.status !== "ACTIVE") continue;
    const order = await reader.order(BigInt(row.id));
    if (
      order &&
      order.owner === maker.publicKey() &&
      order.selling === deployment.usdc &&
      order.buying === deployment.xlm &&
      order.price === MAKER_PRICE &&
      order.amount >= TAKE_USDC * 2n
    ) {
      return order.id;
    }
  }
  return null;
}

async function postOrder(maker) {
  const makerClient = clientFor(maker);
  await makerClient.requote(deployment.usdc, deployment.xlm);
  const { sequence } = await server.getLatestLedger();
  const [, , orderId] = await makerClient.sell({
    kind: OrderKind.Limit,
    trader: maker.publicKey(),
    amount: ORDER_USDC,
    selling: deployment.usdc,
    buying: deployment.xlm,
    price: MAKER_PRICE,
    orders: [],
    expires: 0,
    approve: { amount: ORDER_USDC, liveUntil: sequence + APPROVAL_TTL_LEDGERS, asset: deployment.usdc },
  });
  if (!orderId) throw new Error("Maker limit order was not stored");
  return orderId;
}

async function backend(pathname, body) {
  const res = await fetch(`${backendUrl}${pathname}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function ensureBackend() {
  try {
    const health = await backend("/health");
    if (health.backed === deployment.backed) return null;
  } catch {
    // Start a local backend when none is listening.
  }
  const child = spawn(process.execPath, [path.join(root, "server", "index.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      const health = await backend("/health");
      if (health.backed === deployment.backed) return child;
    } catch {
      // Keep waiting for the listener.
    }
  }
  child.kill();
  throw new Error("Backend did not become healthy");
}

async function previewTake(trader, sellXlm, minUsdc) {
  return backend("/preview", {
    trader,
    sellXlm: sellXlm.toString(),
    minUsdc: minUsdc.toString(),
  });
}

async function prepareTake(trader, sellXlm, minUsdc) {
  return backend("/prepare", {
    trader,
    sellXlm: sellXlm.toString(),
    minUsdc: minUsdc.toString(),
  });
}

async function signPrepared(prepared, keypair) {
  // The trader is the transaction source, so the envelope signature covers the recorded auth.
  const tx = TransactionBuilder.fromXDR(prepared.xdr, prepared.networkPassphrase);
  tx.sign(keypair);
  return tx;
}

async function submitSigned(tx) {
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`Submit failed: ${sent.errorResult ?? sent.status}`);
  return waitFor(sent.hash);
}

function sellFor(usdcAmount, price) {
  return (usdcAmount * price + 10n ** 18n - 1n) / 10n ** 18n;
}

async function waitForPreview(trader, sellXlm, minUsdc, makerAddress) {
  const reader = new AxisContractClient({
    rpcUrl: deployment.rpcUrl,
    contractId: deployment.axis,
    networkPassphrase: Networks.TESTNET,
  });
  let last = null;
  for (let i = 0; i < 12; i++) {
    last = await previewTake(trader, sellXlm, minUsdc);
    if (last.ok && last.orders?.some((order) => order.owner === makerAddress)) return last;
    if (!last.ok && last.orderId) {
      const order = await reader.order(BigInt(last.orderId));
      if (order?.owner === makerAddress) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Preview did not use the maker order: ${JSON.stringify(last)}`);
}

const env = { ...loadEnv(), ...process.env };
if (!env.MAKER_SECRET || !env.TAKER_SECRET) {
  env.MAKER_SECRET = env.MAKER_SECRET || Keypair.random().secret();
  env.TAKER_SECRET = env.TAKER_SECRET || Keypair.random().secret();
  saveEnv(env);
}

const maker = Keypair.fromSecret(env.MAKER_SECRET);
const taker = Keypair.fromSecret(env.TAKER_SECRET);
const child = await ensureBackend();

try {
  await ensureAccount(maker);
  await ensureAccount(taker);
  await addUsdcTrustline(maker);
  await fundMaker(maker);

  const sellXlm = sellFor(TAKE_USDC, MAKER_PRICE);
  const makerClient = clientFor(maker);
  // Post the maker order before asking for a direct quote. The rest of the book may be too thin to quote alone.
  let orderId = await existingMakerOrder(maker);
  if (orderId) {
    const existing = await makerClient.order(orderId);
    await setUsdcAllowance(maker, existing.amount);
  } else {
    orderId = await postOrder(maker);
  }
  const quoted = await quoteDirect(sellXlm);
  const stale = [];
  for (const id of quoted.path[0].orders) {
    const order = await makerClient.order(BigInt(id));
    if (order?.owner === maker.publicKey() && order.amount < TAKE_USDC * 2n && order.id !== orderId) {
      stale.push(order.id);
    }
  }
  if (stale.length) await makerClient.cancel(maker.publicKey(), stale);
  void orderId;
  // One base unit below the exact fill keeps the limit from rounding past the maker price.
  const minUsdc = TAKE_USDC - 1n;

  const ready = await waitForPreview(taker.publicKey(), sellXlm, minUsdc, maker.publicKey());
  const usedOrder = ready.orders.find((order) => order.owner === maker.publicKey());
  const fillPrep = await prepareTake(taker.publicKey(), sellXlm, minUsdc);
  if (!fillPrep.ok) throw new Error(`Prepare refused the fill: ${JSON.stringify(fillPrep)}`);
  const fillTx = await signPrepared(fillPrep, taker);
  const filled = await submitSigned(fillTx);
  if (filled.result.status !== "SUCCESS") throw new Error(`Fill failed: ${filled.hash}`);
  const fillReturn = scValToNative(filled.result.returnValue);

  console.log(
    JSON.stringify(
      {
        step: "filled",
        orderId: usedOrder.id,
        previewUsdc: ready.expectedUsdc,
        sold: fillReturn[0].toString(),
        bought: fillReturn[1].toString(),
        hash: filled.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${filled.hash}`,
      },
      null,
      2,
    ),
  );

  const refuseReady = await waitForPreview(taker.publicKey(), sellXlm, minUsdc, maker.publicKey());
  const refuseOrder = refuseReady.orders.find((order) => order.owner === maker.publicKey());
  const refusePrep = await prepareTake(taker.publicKey(), sellXlm, minUsdc);
  if (!refusePrep.ok) throw new Error(`Prepare refused before the allowance was cleared: ${JSON.stringify(refusePrep)}`);
  const refuseTx = await signPrepared(refusePrep, taker);

  await setUsdcAllowance(maker, 0n);
  // The quote can drop an unbacked maker and list a worse price instead. The signed take still names the prepared order.
  const refusedPreview = await previewTake(taker.publicKey(), sellXlm, minUsdc);
  if (refusedPreview.ok) throw new Error("Preview still accepted the take after the allowance was cleared");

  const beforeMaker = await balances(maker.publicKey());
  const beforeTaker = await balances(taker.publicKey());
  const refused = await submitSigned(refuseTx);
  if (refused.result.status !== "FAILED") {
    throw new Error(`Expected the take to refuse on chain, got ${refused.result.status}: ${refused.hash}`);
  }
  const named = await backend("/result", { hash: refused.hash });
  if (named.orderId !== refuseOrder.id) {
    throw new Error(`On-chain refusal named ${named.orderId ?? "no order"}, expected ${refuseOrder.id}: ${JSON.stringify(named)}`);
  }

  const afterMaker = await balances(maker.publicKey());
  const afterTaker = await balances(taker.publicKey());
  // The refused transaction still pays a network fee. The USDC balances, and the maker XLM, stay put.
  if (beforeMaker.usdc !== afterMaker.usdc || beforeTaker.usdc !== afterTaker.usdc || beforeMaker.xlm !== afterMaker.xlm) {
    throw new Error(
      `Balances changed on the refused take: ${JSON.stringify({ beforeMaker, afterMaker, beforeTaker, afterTaker })}`,
    );
  }
  const takerXlmDrop = Number(beforeTaker.xlm) - Number(afterTaker.xlm);
  if (takerXlmDrop < 0 || takerXlmDrop > 1) {
    throw new Error(`Taker XLM moved by ${takerXlmDrop}, more than a network fee`);
  }

  console.log(
    JSON.stringify(
      {
        step: "refused",
        orderId: named.orderId,
        reason: named.reason ?? refusedPreview.reason,
        hash: refused.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${refused.hash}`,
        balancesUnchanged: true,
      },
      null,
      2,
    ),
  );

  const remaining = await clientFor(maker).order(BigInt(refuseOrder.id));
  if (!remaining) throw new Error(`Order ${refuseOrder.id} disappeared before the allowance was restored`);
  await setUsdcAllowance(maker, remaining.amount);
  const again = await prepareTake(taker.publicKey(), sellXlm, minUsdc);
  if (!again.ok) throw new Error(`Prepare refused after the allowance was restored: ${JSON.stringify(again)}`);
  const againTx = await signPrepared(again, taker);
  const restored = await submitSigned(againTx);
  if (restored.result.status !== "SUCCESS") throw new Error(`Restored take failed: ${restored.hash}`);

  console.log(
    JSON.stringify(
      {
        step: "filled-again",
        hash: restored.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${restored.hash}`,
      },
      null,
      2,
    ),
  );
} finally {
  if (child) child.kill();
}
