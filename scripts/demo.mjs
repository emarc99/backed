// Staged testnet demo: a smart wallet (contract account) pays a merchant an exact USDC invoice with
// XLM on AXIS, with a dead order listed first. The script posts both maker orders itself, priced far
// above the market so trading bots leave them alone, and cancels them before it exits.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AxisContractClient, OrderKind } from "@axis-markets/client";
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { axisOutcome, deployment, invoiceStatus } from "../server/handlers.mjs";
import { contractCode } from "../server/payments.mjs";

const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
const server = new rpc.Server(deployment.rpcUrl);
const horizon = new Horizon.Server(deployment.horizonUrl);
const usdcAsset = new Asset("USDC", deployment.usdcIssuer);

const INVOICE_USDC = 1_000_000n; // 0.1 USDC
const MAX_XLM = 10_000_000n; // 1 XLM: the live order below asks 0.9 XLM for 0.1 USDC
const PRICE_SCALE = 10n ** 18n;
const DEAD_ORDER = { usdc: 200_000n, price: 8n * PRICE_SCALE }; // 0.02 USDC at 8 XLM per USDC
const LIVE_ORDER = { usdc: 1_500_000n, price: 9n * PRICE_SCALE }; // 0.15 USDC at 9 XLM per USDC
const STANDING_ALLOWANCE = 50_000_000n; // 5 XLM the wallet has already granted AXIS
const KEY_NAMES = [
  "DEMO_FEE_PAYER_SECRET",
  "DEMO_WALLET_OWNER_SECRET",
  "DEMO_MERCHANT_SECRET",
  "DEMO_MAKER_SECRET",
  "DEMO_DEAD_MAKER_SECRET",
];

const address = (value) => new Address(value).toScVal();
const i128 = (value) => nativeToScVal(value, { type: "i128" });
const u32 = (value) => nativeToScVal(value, { type: "u32" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const explorer = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const show = (step, fields) => console.log(JSON.stringify({ step, ...fields }, null, 2));
function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** Demo keys live in .env (git ignores it). Existing lines are kept. */
function loadKeys() {
  const text = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const stored = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) stored[match[1]] = match[2];
  }
  const added = [];
  const keys = {};
  for (const name of KEY_NAMES) {
    let secret = process.env[name] || stored[name];
    if (!secret) {
      secret = Keypair.random().secret();
      added.push(`${name}=${secret}`);
    }
    keys[name] = Keypair.fromSecret(secret);
  }
  if (added.length) {
    const lead = text && !text.endsWith("\n") ? "\n" : "";
    appendFileSync(envPath, `${lead}# Testnet demo keys\n${added.join("\n")}\n`);
  }
  return keys;
}

/** Testnet Horizon and Friendbot sometimes fail for a moment. Retry anything but a client error. */
async function retry(request) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const status = error?.response?.status;
      if (attempt === 5 || (status >= 400 && status < 500)) throw error;
      await sleep(attempt * 2000);
    }
  }
}

const loadAccount = (publicKey) => retry(() => horizon.loadAccount(publicKey));
// Resubmitting a signed transaction is safe: Horizon returns the first result for the same hash.
const submitClassic = (tx) => retry(() => horizon.submitTransaction(tx));

// A busy testnet RPC rejects a simulation with "preflight queue full". Nothing has been submitted
// at that point, so the same call can safely run again. Other errors are not retried here.
async function retryBusyRpc(request) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (attempt === 6 || !/preflight queue full/i.test(error?.message)) throw error;
      await sleep(attempt * 2000);
    }
  }
}

const simulate = (tx) => retryBusyRpc(() => server.simulateTransaction(tx));
const prepare = (tx) => retryBusyRpc(() => server.prepareTransaction(tx));

async function friendbot(target) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${target}`);
  if (!res.ok) throw new Error(`Friendbot could not fund ${target}: ${res.status}`);
}

async function ensureAccount(keypair) {
  try {
    await loadAccount(keypair.publicKey());
  } catch (error) {
    if (error?.response?.status !== 404) throw error;
    await retry(() => friendbot(keypair.publicKey()));
  }
}

async function ensureTrustline(keypair) {
  const account = await loadAccount(keypair.publicKey());
  if (account.balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === deployment.usdcIssuer)) return;
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: usdcAsset }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  await submitClassic(tx);
}

async function view(contractId, method, args) {
  const tx = new TransactionBuilder(new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await simulate(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

const balanceOf = (token, holder) => view(token, "balance", [address(holder)]);

/** The allowance entry as the token stores it, including the ledger it expires at. */
async function allowanceEntry(token, from, spender) {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(token).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Allowance"),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("from"), val: address(from) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("spender"), val: address(spender) }),
        ]),
      ]),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
  const { entries } = await server.getLedgerEntries(key);
  if (!entries.length) return { amount: "0", expiresAtLedger: 0 };
  const value = scValToNative(entries[0].val.contractData.val);
  return { amount: value.amount.toString(), expiresAtLedger: Number(value.live_until_ledger) };
}

async function submit(tx) {
  let sent = await server.sendTransaction(tx);
  for (let attempt = 0; sent.status === "TRY_AGAIN_LATER" && attempt < 5; attempt++) {
    await sleep(3000);
    sent = await server.sendTransaction(tx);
  }
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
    throw new Error(`Submit failed: ${sent.status} ${JSON.stringify(sent.errorResult ?? "")}`);
  }
  for (let i = 0; i < 60; i++) {
    const found = await server.getTransaction(sent.hash);
    if (found.status === "SUCCESS") return { hash: sent.hash, value: found.returnValue, events: found.diagnosticEventsXdr };
    if (found.status === "FAILED") throw new Error(`Transaction failed: ${explorer(sent.hash)}`);
    await sleep(1000);
  }
  throw new Error(`Transaction ${sent.hash} was not confirmed`);
}

async function transaction(sourceKey, operation) {
  return new TransactionBuilder(await server.getAccount(sourceKey.publicKey()), {
    fee: "10000", // a bid: the 100-stroop minimum can be left out of busy testnet ledgers
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
}

/** A contract call signed by a classic account. */
async function invoke(keypair, contractId, method, args) {
  const prepared = await prepare(await transaction(keypair, new Contract(contractId).call(method, ...args)));
  prepared.sign(keypair);
  return submit(prepared);
}

/** Simulate a call that the smart wallet must authorize, without signing it yet. */
async function recordWalletCall(feePayer, contractId, method, args) {
  const operation = Operation.invokeContractFunction({ contract: contractId, function: method, args });
  return simulate(await transaction(feePayer, operation));
}

/**
 * A call authorized by the smart wallet: simulate to get its auth entry, sign that with the owner
 * key, simulate again so __check_auth is costed, then the fee payer signs and submits.
 */
async function invokeFromWallet(feePayer, owner, contractId, method, args) {
  const recorded = await recordWalletCall(feePayer, contractId, method, args);
  if (rpc.Api.isSimulationError(recorded)) throw new Error(recorded.error);
  const { sequence } = await server.getLatestLedger();
  const auth = await Promise.all(
    recorded.result.auth.map((entry) => authorizeEntry(entry, owner, sequence + 100, Networks.TESTNET)),
  );
  const signed = await transaction(feePayer, Operation.invokeContractFunction({ contract: contractId, function: method, args, auth }));
  const enforced = await simulate(signed);
  if (rpc.Api.isSimulationError(enforced)) throw new Error(enforced.error);
  const prepared = rpc.assembleTransaction(signed, enforced).build();
  prepared.sign(feePayer);
  return submit(prepared);
}

async function deployWallet(feePayer, owner) {
  const operation = Operation.createCustomContract({
    address: new Address(feePayer.publicKey()),
    wasmHash: Buffer.from(deployment.demoWalletWasm, "hex"),
    salt: randomBytes(32),
    constructorArgs: [nativeToScVal(owner.rawPublicKey(), { type: "bytes" })],
  });
  const prepared = await prepare(await transaction(feePayer, operation));
  prepared.sign(feePayer);
  const created = await submit(prepared);
  return scValToNative(created.value);
}

function axisClient(keypair) {
  return new AxisContractClient({
    publicKey: keypair.publicKey(),
    signTransaction: async (envelope, opts) => {
      const tx = TransactionBuilder.fromXDR(envelope, opts.networkPassphrase);
      tx.sign(keypair);
      return { signedTxXdr: tx.toXDR() };
    },
    rpcUrl: deployment.rpcUrl,
    contractId: deployment.axis,
    networkPassphrase: Networks.TESTNET,
  });
}

/**
 * Buy a demo maker's USDC inventory with a classic path payment. The classic testnet DEX is much
 * deeper than AXIS testnet, so the demo does not depend on other people's AXIS orders.
 */
async function fundMaker(keypair, need) {
  const held = await balanceOf(deployment.usdc, keypair.publicKey());
  if (held >= need) return;
  const short = need - held;
  const amount = `${short / 10_000_000n}.${(short % 10_000_000n).toString().padStart(7, "0")}`;
  const { records } = await retry(() => horizon.strictReceivePaths([Asset.native()], usdcAsset, amount).call());
  const best = records.sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
  check(best, "No testnet market sells USDC for XLM right now. Try again in a few minutes.");
  const tx = new TransactionBuilder(await loadAccount(keypair.publicKey()), {
    fee: "10000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: (Number(best.source_amount) * 1.2).toFixed(7),
        destination: keypair.publicKey(),
        destAsset: usdcAsset,
        destAmount: amount,
        path: best.path.map((hop) =>
          hop.asset_type === "native" ? Asset.native() : new Asset(hop.asset_code, hop.asset_issuer),
        ),
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  await submitClassic(tx);
}

async function postOrder(keypair, order) {
  const client = axisClient(keypair);
  await retryBusyRpc(() => client.requote(deployment.usdc, deployment.xlm));
  const { sequence } = await server.getLatestLedger();
  const [, , orderId] = await retryBusyRpc(() => client.sell({
    kind: OrderKind.Limit,
    trader: keypair.publicKey(),
    amount: order.usdc,
    selling: deployment.usdc,
    buying: deployment.xlm,
    price: order.price,
    orders: [],
    expires: 0,
    approve: { asset: deployment.usdc, amount: order.usdc, liveUntil: sequence + 10_000 },
  }));
  check(orderId, "AXIS did not store the maker order");
  return orderId;
}

async function cancelOrder(keypair, orderId) {
  const update = xdr.ScVal.scvMap(
    [
      ["amount", i128(0n)],
      ["expires", nativeToScVal(0n, { type: "u64" })],
      ["id", nativeToScVal(orderId, { type: "u128" })],
      ["price", i128(PRICE_SCALE)],
    ].map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })),
  );
  await invoke(keypair, deployment.axis, "update", [address(keypair.publicKey()), xdr.ScVal.scvVec([update]), xdr.ScVal.scvVec([])]);
}

console.log("Staged testnet demo: a smart wallet pays a USDC invoice with XLM through AXIS.");
console.log(`Backed ${deployment.backed}`);
const keys = loadKeys();
const feePayer = keys.DEMO_FEE_PAYER_SECRET;
const owner = keys.DEMO_WALLET_OWNER_SECRET;
const merchant = keys.DEMO_MERCHANT_SECRET;
const maker = keys.DEMO_MAKER_SECRET;
const deadMaker = keys.DEMO_DEAD_MAKER_SECRET;

for (const keypair of [feePayer, merchant, maker, deadMaker]) await ensureAccount(keypair);
for (const keypair of [merchant, maker, deadMaker]) await ensureTrustline(keypair);
const wallet = await deployWallet(feePayer, owner);
await retry(() => friendbot(wallet));
show("smart-wallet", { wallet, note: "contract account with one ed25519 owner, funded with XLM; no trustline" });
await fundMaker(maker, LIVE_ORDER.usdc);
await fundMaker(deadMaker, DEAD_ORDER.usdc);

const posted = [];
try {
  const deadId = await postOrder(deadMaker, DEAD_ORDER);
  posted.push([deadMaker, deadId]);
  const { sequence } = await server.getLatestLedger();
  await invoke(deadMaker, deployment.usdc, "approve", [address(deadMaker.publicKey()), address(deployment.axis), i128(0n), u32(sequence + 1_000)]);
  const liveId = await postOrder(maker, LIVE_ORDER);
  posted.push([maker, liveId]);
  show("orders", { dead: String(deadId), live: String(liveId), note: "the dead order's maker revoked its USDC allowance" });

  await invokeFromWallet(feePayer, owner, deployment.xlm, "approve", [address(wallet), address(deployment.axis), i128(STANDING_ALLOWANCE), u32(sequence + 100_000)]);

  const invoiceId = `DEMO-${randomBytes(4).toString("hex").toUpperCase()}`;
  const args = [
    address(wallet),
    address(merchant.publicKey()),
    nativeToScVal(invoiceId, { type: "string" }),
    i128(INVOICE_USDC),
    i128(MAX_XLM),
    nativeToScVal([deadId, liveId], { type: "u128" }),
  ];
  const before = {
    allowance: await allowanceEntry(deployment.xlm, wallet, deployment.axis),
    merchantUsdc: await balanceOf(deployment.usdc, merchant.publicKey()),
    walletXlm: await balanceOf(deployment.xlm, wallet),
  };

  const paid = await invokeFromWallet(feePayer, owner, deployment.backed, "pay_invoice", args);
  const receipt = scValToNative(paid.value);
  const { fills, skipped } = axisOutcome(paid.events);
  const after = {
    allowance: await allowanceEntry(deployment.xlm, wallet, deployment.axis),
    merchantUsdc: await balanceOf(deployment.usdc, merchant.publicKey()),
    walletXlm: await balanceOf(deployment.xlm, wallet),
  };

  check(skipped.includes(String(deadId)), "AXIS did not skip the dead order");
  check(fills.some((fill) => fill.id === String(liveId)), "AXIS did not fill the live order");
  check(after.merchantUsdc - before.merchantUsdc === INVOICE_USDC, "The merchant did not receive the exact invoice amount");
  check(before.walletXlm - after.walletXlm === receipt.xlm_spent, "The wallet paid something other than the XLM spent");
  check(JSON.stringify(after.allowance) === JSON.stringify(before.allowance), "The wallet's standing allowance changed");
  const status = await retryBusyRpc(() => invoiceStatus({ merchant: merchant.publicKey(), invoice: invoiceId }));
  check(status.paid && status.receipt.usdc === String(INVOICE_USDC), "The merchant receipt is missing");

  show("paid", {
    invoiceId,
    merchant: merchant.publicKey(),
    merchantReceivedUsdc: Number(after.merchantUsdc - before.merchantUsdc) / 1e7,
    walletSpentXlm: Number(receipt.xlm_spent) / 1e7,
    maxSignedXlm: Number(MAX_XLM) / 1e7,
    skippedByAxis: skipped,
    standingAllowanceBefore: before.allowance,
    standingAllowanceAfter: after.allowance,
    explorer: explorer(paid.hash),
    merchantReceipt: `/receipt?merchant=${merchant.publicKey()}&invoice=${invoiceId}`,
  });

  const again = await recordWalletCall(feePayer, deployment.backed, "pay_invoice", args);
  check(rpc.Api.isSimulationError(again) && contractCode(again.error) === 104, "A second payment of the same invoice was not refused");
  show("second-payment", { refused: "InvoiceAlreadyPaid (contract error 104)", note: "simulated, so nothing was submitted" });
} finally {
  for (const [keypair, orderId] of posted) await cancelOrder(keypair, orderId);
  if (posted.length) console.log(`Cancelled the demo's ${posted.length} order(s).`);
}
