// A merchant issues a testnet invoice. A disposable smart wallet pays it with XLM through AXIS,
// skipping a dead order. Only this run's two short-lived orders are matched and cancelled.
import { randomBytes } from "node:crypto";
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
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  contract,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { axisOutcome, deployment, invoiceStatus } from "../server/handlers.mjs";
import { contractCode } from "../server/payments.mjs";

check(
  deployment.backed && StrKey.isValidContract(deployment.backed) && deployment.backed === process.env.BACKED_V2_ID?.trim(),
  "Set BACKED_V2_ID to a deployed Backed v2 testnet contract (C...) before running the demo.",
);
const server = new rpc.Server(deployment.rpcUrl);
// Reject a missing or legacy deployment before creating keys, funding accounts or posting orders.
const spec = contract.Spec.fromWasm(await server.getContractWasmByContractId(deployment.backed));
spec.getFunc("issue_invoice");
spec.getFunc("pay_invoice");
const horizon = new Horizon.Server(deployment.horizonUrl);
const usdcAsset = new Asset("USDC", deployment.usdcIssuer);

const INVOICE_USDC = 1_000_000n; // 0.1 USDC
const MAX_XLM = 10_000_000n; // 1 XLM: the live order below asks 0.9 XLM for 0.1 USDC
const PRICE_SCALE = 10n ** 18n;
const DEAD_ORDER = { usdc: 200_000n, price: 8n * PRICE_SCALE }; // 0.02 USDC at 8 XLM per USDC
const LIVE_ORDER = { usdc: 1_500_000n, price: 9n * PRICE_SCALE }; // 0.15 USDC at 9 XLM per USDC
const EXPECTED_XLM = (INVOICE_USDC * LIVE_ORDER.price) / PRICE_SCALE;
const STANDING_ALLOWANCE = 50_000_000n; // 5 XLM the wallet has already granted AXIS

const address = (value) => new Address(value).toScVal();
const i128 = (value) => nativeToScVal(value, { type: "i128" });
const u32 = (value) => nativeToScVal(value, { type: "u32" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const explorer = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const show = (step, fields) => console.log(JSON.stringify({ step, ...fields }, null, 2));
function check(condition, message) {
  if (!condition) throw new Error(message);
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

async function expectRefusal(feePayer, args, code) {
  const sim = await recordWalletCall(feePayer, deployment.backed, "pay_invoice", args);
  check(
    rpc.Api.isSimulationError(sim) && contractCode(sim.error) === code,
    `Expected contract error ${code}, got ${sim.error ?? "a successful simulation"}`,
  );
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
  // Use the existing oracle cache; never refresh shared market records for a demo.
  const { sequence } = await server.getLatestLedger();
  const [, , orderId] = await retryBusyRpc(() => client.sell({
    kind: OrderKind.Limit,
    trader: keypair.publicKey(),
    amount: order.usdc,
    selling: deployment.usdc,
    buying: deployment.xlm,
    price: order.price,
    orders: [], // never cross the public book
    expires: Math.floor(Date.now() / 1000) + 15 * 60, // bound the lifetime even if interrupted
    approve: { asset: deployment.usdc, amount: order.usdc, liveUntil: sequence + 10_000 },
  }));
  check(orderId != null, "AXIS did not store the maker order");
  return orderId;
}

console.log("Staged testnet demo: a smart wallet pays a USDC invoice with XLM through AXIS.");
console.log(`Backed ${deployment.backed}`);
const feePayer = Keypair.random();
const owner = Keypair.random();
const merchant = Keypair.random();
const maker = Keypair.random();
const deadMaker = Keypair.random();

for (const keypair of [feePayer, merchant, maker, deadMaker]) await retry(() => friendbot(keypair.publicKey()));
for (const keypair of [merchant, maker, deadMaker]) await ensureTrustline(keypair);

const invoiceId = `DEMO-${randomBytes(4).toString("hex").toUpperCase()}`;
const invoiceKey = [address(merchant.publicKey()), nativeToScVal(invoiceId, { type: "string" })];
const readInvoice = () => retryBusyRpc(() => invoiceStatus({ merchant: merchant.publicKey(), invoice: invoiceId }));
async function checkOpenInvoice() {
  const status = await readInvoice();
  check(status.issued && status.usdc === String(INVOICE_USDC), "The issued invoice amount is missing or incorrect");
  check(status.paid === false && !status.receipt, "Expected an open invoice without a payment receipt");
}

const issued = await invoke(merchant, deployment.backed, "issue_invoice", [...invoiceKey, i128(INVOICE_USDC)]);
await checkOpenInvoice();
show("issued", { invoiceId, merchant: merchant.publicKey(), usdc: Number(INVOICE_USDC) / 1e7, explorer: explorer(issued.hash) });

const wallet = await deployWallet(feePayer, owner);
check(StrKey.isValidContract(wallet), "Expected a C... smart wallet");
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

  const paymentArgs = (usdc, maxXlm) => [
    address(wallet),
    ...invoiceKey,
    i128(usdc),
    i128(maxXlm),
    nativeToScVal([deadId, liveId], { type: "u128" }),
  ];
  await expectRefusal(feePayer, paymentArgs(INVOICE_USDC - 1n, MAX_XLM), 108);
  await checkOpenInvoice();
  show("short-payment", { refused: "One USDC stroop short (108)", simulated: true, invoice: "open" });
  await expectRefusal(feePayer, paymentArgs(INVOICE_USDC, EXPECTED_XLM - 1n), 709);
  await checkOpenInvoice();
  show("low-budget", { refused: "AXIS NotFilled (709)", simulated: true, invoice: "open" });

  const args = paymentArgs(INVOICE_USDC, MAX_XLM);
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
  check(fills.length === 1 && fills[0].id === String(liveId), "AXIS did not fill only the live demo order");
  check(after.merchantUsdc - before.merchantUsdc === INVOICE_USDC, "The merchant did not receive the exact invoice amount");
  check(receipt.payer === wallet && receipt.usdc_amount === INVOICE_USDC, "Unexpected payment payer or amount");
  check(receipt.max_xlm === MAX_XLM && receipt.xlm_spent === EXPECTED_XLM, "Unexpected XLM budget or spend");
  check(JSON.stringify(after.allowance) === JSON.stringify(before.allowance), "The wallet's standing allowance changed");
  const status = await readInvoice();
  check(status.issued && status.usdc === String(INVOICE_USDC) && status.paid, "Expected the issued invoice to be paid");
  const saved = status.receipt;
  check(saved?.payer === wallet && saved.usdc === status.usdc, "The stored receipt does not match the smart-wallet payment");
  check(saved.xlm === String(receipt.xlm_spent) && saved.maxXlm === String(receipt.max_xlm), "Stored XLM amounts differ");
  const refund = BigInt(saved.maxXlm) - BigInt(saved.xlm);
  check(refund > 0n && after.walletXlm === before.walletXlm - MAX_XLM + refund, "Wallet balance does not reflect the refund");

  show("paid", {
    invoiceId,
    merchant: merchant.publicKey(),
    payer: saved.payer,
    merchantReceivedUsdc: Number(after.merchantUsdc - before.merchantUsdc) / 1e7,
    walletSpentXlm: Number(saved.xlm) / 1e7,
    maxSignedXlm: Number(saved.maxXlm) / 1e7,
    refundedXlm: Number(refund) / 1e7,
    skippedByAxis: skipped,
    standingAllowanceBefore: before.allowance,
    standingAllowanceAfter: after.allowance,
    explorer: explorer(paid.hash),
    merchantReceipt: `/receipt?merchant=${merchant.publicKey()}&invoice=${invoiceId}`,
  });

  await expectRefusal(feePayer, args, 104);
  show("second-payment", { refused: "InvoiceAlreadyPaid (contract error 104)", note: "simulated, so nothing was submitted" });
} finally {
  for (const [keypair, orderId] of posted) {
    try {
      const client = axisClient(keypair);
      await retryBusyRpc(() => client.cancel(keypair.publicKey(), [orderId]));
      console.log(`Cancelled demo order ${orderId}.`);
    } catch (error) {
      console.error(`Could not cancel demo order ${orderId}: ${error.message}`);
      process.exitCode = 1; // still attempt cleanup of the other maker's order
    }
  }
}
