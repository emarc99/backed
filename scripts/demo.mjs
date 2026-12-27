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

const ORDER_USDC = 2_000_000n;
const MAKER1_FILL_USDC = 1_000_000n;
const ROUTE_USDC = 3_000_000n;
const INVOICE_USDC = 1_000_000n;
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
    `MAKER2_SECRET=${values.MAKER2_SECRET}`,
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

async function fundMaker(maker, needUsdc) {
  const makerClient = clientFor(maker);
  await makerClient.requote(deployment.usdc, deployment.xlm);
  for (let round = 0; round < 16; round++) {
    const held = await usdcBalance(maker.publicKey());
    if (held >= needUsdc) return;
    const need = needUsdc - held;
    let fund = null;
    let fundAmount = 0n;
    let bestBought = 0n;
    for (const xlm of [9n, 8n, 5n, 4n, 2n, 1n]) {
      const amount = xlm * 10_000_000n;
      try {
        const quoted = await quoteDirect(amount);
        const bought = BigInt(quoted.bought ?? quoted.buyingAmount ?? 0);
        if (bought > bestBought) {
          fund = quoted;
          fundAmount = amount;
          bestBought = bought;
        }
        if (bought >= need) break;
      } catch {
        // A smaller sell can still quote when the book cannot fill a larger one.
      }
    }
    if (!fund || bestBought === 0n) {
      throw new Error("AXIS quote failed: Not enough liquidity on the DEX.. Check the AXIS demo app.");
    }
    const { sequence } = await server.getLatestLedger();
    await makerClient.sell({
      kind: OrderKind.Fill,
      trader: maker.publicKey(),
      amount: fundAmount,
      selling: deployment.xlm,
      buying: deployment.usdc,
      price: 100n,
      orders: fund.path[0].orders.map((id) => BigInt(id)),
      approve: { amount: fundAmount, liveUntil: sequence + APPROVAL_TTL_LEDGERS, asset: deployment.xlm },
    });
  }
  if ((await usdcBalance(maker.publicKey())) < needUsdc) {
    throw new Error(`Maker still holds less than ${needUsdc} USDC base units after funding. Check the AXIS demo app.`);
  }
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

async function readyOrder(maker) {
  // A fresh order keeps the staged sizes known. A reused order may already be partly filled.
  void maker;
  return postOrder(maker);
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

async function signPrepared(prepared, keypair) {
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

function assertBalances(beforeMaker, afterMaker, beforeTaker, afterTaker) {
  if (beforeMaker.usdc !== afterMaker.usdc || beforeTaker.usdc !== afterTaker.usdc || beforeMaker.xlm !== afterMaker.xlm) {
    throw new Error(
      `Balances changed on the refused take: ${JSON.stringify({ beforeMaker, afterMaker, beforeTaker, afterTaker })}`,
    );
  }
  const takerXlmDrop = Number(beforeTaker.xlm) - Number(afterTaker.xlm);
  if (takerXlmDrop < 0 || takerXlmDrop > 1) {
    throw new Error(`Taker XLM moved by ${takerXlmDrop}, more than a network fee`);
  }
}

const env = { ...loadEnv(), ...process.env };
let wroteEnv = false;
if (!env.MAKER_SECRET) {
  env.MAKER_SECRET = Keypair.random().secret();
  wroteEnv = true;
}
if (!env.MAKER2_SECRET) {
  env.MAKER2_SECRET = Keypair.random().secret();
  wroteEnv = true;
}
if (!env.TAKER_SECRET) {
  env.TAKER_SECRET = Keypair.random().secret();
  wroteEnv = true;
}
if (wroteEnv) saveEnv(env);

const maker1 = Keypair.fromSecret(env.MAKER_SECRET);
const maker2 = Keypair.fromSecret(env.MAKER2_SECRET);
const taker = Keypair.fromSecret(env.TAKER_SECRET);
const child = await ensureBackend();

try {
  console.log("Staged mechanism test. This demo posts two makers, then clears maker 2 before a signed take.");

  await ensureAccount(maker1);
  await ensureAccount(maker2);
  await ensureAccount(taker);
  await addUsdcTrustline(maker1);
  await addUsdcTrustline(maker2);
  await addUsdcTrustline(taker);
  await fundMaker(maker1, ORDER_USDC);
  await fundMaker(maker2, ORDER_USDC);

  const order1 = await readyOrder(maker1);
  const order2 = await readyOrder(maker2);
  const orderIds = [order1.toString(), order2.toString()];

  const routeSell = sellFor(ROUTE_USDC, MAKER_PRICE);
  const routeMin = ROUTE_USDC - 1n;
  const routeBody = {
    trader: taker.publicKey(),
    mode: "sell",
    sellXlm: routeSell.toString(),
    minUsdc: routeMin.toString(),
    orderIds,
    evict: false,
  };

  let prepared = null;
  let preview = null;
  for (let i = 0; i < 12; i++) {
    preview = await backend("/preview", routeBody);
    if (preview.ok && preview.orders?.length === 2) {
      prepared = await backend("/prepare", routeBody);
      if (prepared.ok) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!prepared?.ok) {
    throw new Error(`Two-maker route was not ready while both makers were backed: ${JSON.stringify({ preview, prepared })}`);
  }
  const signedRoute = await signPrepared(prepared, taker);

  await setUsdcAllowance(maker2, 0n);
  const beforeMaker1 = await balances(maker1.publicKey());
  const beforeMaker2 = await balances(maker2.publicKey());
  const beforeTaker = await balances(taker.publicKey());
  const refused = await submitSigned(signedRoute);
  if (refused.result.status !== "FAILED") {
    throw new Error(`Expected the two-maker take to refuse on chain, got ${refused.result.status}: ${refused.hash}`);
  }
  const named = await backend("/result", { hash: refused.hash });
  if (named.orderId !== order2.toString() || named.index !== 1) {
    throw new Error(`On-chain refusal named ${JSON.stringify(named)}, expected order ${order2} at index 1`);
  }
  const afterMaker1 = await balances(maker1.publicKey());
  const afterMaker2 = await balances(maker2.publicKey());
  const afterTaker = await balances(taker.publicKey());
  assertBalances(beforeMaker1, afterMaker1, beforeTaker, afterTaker);
  if (beforeMaker2.usdc !== afterMaker2.usdc || beforeMaker2.xlm !== afterMaker2.xlm) {
    throw new Error(`Maker 2 balances changed on the refused take: ${JSON.stringify({ beforeMaker2, afterMaker2 })}`);
  }

  console.log(
    JSON.stringify(
      {
        step: "two-maker-refuse",
        label: "staged mechanism test",
        orderIds,
        namedOrder: named.orderId,
        index: named.index,
        reason: named.reason,
        hash: refused.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${refused.hash}`,
        balancesUnchanged: true,
      },
      null,
      2,
    ),
  );

  // The two-maker route still needs maker 2. Eviction drops that unbacked order.
  // Maker 1 alone cannot cover the same route, so the clean fill is a smaller take.
  const routeEvict = await backend("/preview", { ...routeBody, evict: true });
  if (!routeEvict.evicted?.includes(order2.toString())) {
    throw new Error(`Eviction did not drop maker 2: ${JSON.stringify(routeEvict)}`);
  }

  const fillSell = sellFor(MAKER1_FILL_USDC, MAKER_PRICE);
  const fillMin = MAKER1_FILL_USDC - 1n;
  const fillBody = {
    trader: taker.publicKey(),
    mode: "sell",
    sellXlm: fillSell.toString(),
    minUsdc: fillMin.toString(),
    orderIds: [order1.toString()],
  };
  const fillPreview = await backend("/preview", fillBody);
  if (!fillPreview.ok || fillPreview.orders?.[0]?.id !== order1.toString()) {
    throw new Error(`Maker 1 could not fill the smaller take: ${JSON.stringify(fillPreview)}`);
  }
  const fillPrep = await backend("/prepare", fillBody);
  if (!fillPrep.ok) throw new Error(`Prepare refused the maker 1 fill: ${JSON.stringify(fillPrep)}`);
  const filled = await submitSigned(await signPrepared(fillPrep, taker));
  if (filled.result.status !== "SUCCESS") throw new Error(`Maker 1 fill failed: ${filled.hash}`);
  const fillReturn = scValToNative(filled.result.returnValue);

  console.log(
    JSON.stringify(
      {
        step: "evicted-fill",
        label: "staged mechanism test",
        evicted: routeEvict.evicted,
        routeAfterEviction: routeEvict.ok ? "filled" : routeEvict.reason,
        orderId: order1.toString(),
        sold: fillReturn[0].toString(),
        bought: fillReturn[1].toString(),
        hash: filled.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${filled.hash}`,
      },
      null,
      2,
    ),
  );

  const remaining = await clientFor(maker1).order(order1);
  if (!remaining || remaining.amount < INVOICE_USDC) {
    throw new Error(`Maker 1 order ${order1} cannot cover the exact-USDC invoice`);
  }
  await setUsdcAllowance(maker1, remaining.amount);
  const maxXlm = sellFor(INVOICE_USDC, MAKER_PRICE) + 1_000_000n;
  const invoiceBody = {
    trader: taker.publicKey(),
    mode: "invoice",
    exactUsdc: INVOICE_USDC.toString(),
    maxXlm: maxXlm.toString(),
    orderIds: [order1.toString()],
  };
  const invoicePrep = await backend("/prepare", invoiceBody);
  if (!invoicePrep.ok) throw new Error(`Prepare refused pay_exact_out: ${JSON.stringify(invoicePrep)}`);
  const invoiced = await submitSigned(await signPrepared(invoicePrep, taker));
  if (invoiced.result.status !== "SUCCESS") throw new Error(`Exact-USDC fill failed: ${invoiced.hash}`);
  const invoiceReturn = scValToNative(invoiced.result.returnValue);
  if (BigInt(invoiceReturn[1]) !== INVOICE_USDC) {
    throw new Error(`pay_exact_out bought ${invoiceReturn[1]}, expected ${INVOICE_USDC}`);
  }

  console.log(
    JSON.stringify(
      {
        step: "pay-exact-out",
        label: "staged mechanism test",
        sold: invoiceReturn[0].toString(),
        bought: invoiceReturn[1].toString(),
        hash: invoiced.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${invoiced.hash}`,
      },
      null,
      2,
    ),
  );
} finally {
  if (child) child.kill();
}
