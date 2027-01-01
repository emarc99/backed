import assert from "node:assert/strict";
import test from "node:test";
import * as sdk from "@stellar/stellar-sdk";
import legacy from "../deployments.json" with { type: "json" };
import { createDemo, verifyReceipt, walletEntry } from "../web/wallet.js";
import { contractCode, errorReason, parseOrderIds } from "./payments.mjs";

const { Address, Contract, StrKey, nativeToScVal, rpc, xdr } = sdk;
const wallet = StrKey.encodeContract(new Uint8Array(32).fill(1));
const backed = StrKey.encodeContract(new Uint8Array(32).fill(2));
const merchant = sdk.Keypair.random().publicKey();
const addr = (key) => new Address(key).toScVal();
const val = (amount) => nativeToScVal(amount, { type: "i128" });
const payment = new Contract(backed).call("pay_invoice", addr(wallet), addr(merchant),
  nativeToScVal("INV-7"), val(1_000_000n), val(10_000_000n), nativeToScVal([1n], { type: "u128" }));
const transfer = (amount) => new Contract(legacy.xlm).call("transfer", addr(wallet), addr(backed), val(amount));
const expectedTransfer = transfer(10_000_000n);

function invocation(op, subInvocations = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      op.body.value.hostFunction.invokeContract,
    ),
    subInvocations,
  });
}

function entry(payer, transfers) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
      address: new Address(payer).toScAddress(), nonce: 17n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: invocation(payment, transfers.map((op) => invocation(op))),
  });
}

test("wallet signs only this C account, payment, order list and one bounded XLM transfer", async () => {
  const checked = (entries) => walletEntry(sdk, entries, wallet, payment, expectedTransfer);
  const valid = entry(wallet, [expectedTransfer]);
  assert.equal(checked([valid]), valid);
  const signed = await sdk.authorizeEntry(valid, sdk.Keypair.random(), 150, sdk.Networks.TESTNET, wallet);
  const info = sdk.inspectAuthEntry(signed);
  assert.equal(info.address, wallet);
  assert.equal(info.signatureExpirationLedger, 150);
  assert.equal(info.signed, true);
  for (const invalid of [
    [], [valid, valid], [entry(merchant, [expectedTransfer])], [entry(wallet, [])],
    [entry(wallet, [transfer(10_000_001n)])], [entry(wallet, [expectedTransfer, expectedTransfer])],
  ]) assert.throws(() => checked(invalid), /authorization/);
  assert.throws(() => walletEntry(sdk, [valid], wallet, new Contract(backed).call("other"), expectedTransfer));
});

test("receipt verification fails closed on the wrong payer, ledger, amount or budget", () => {
  const receipt = { payer: wallet, ledger: 42, usdc_amount: 1_000_000n, xlm_spent: 9_000_000n, max_xlm: 10_000_000n };
  assert.deepEqual(verifyReceipt(receipt, wallet, 42), { ledger: 42, spent: 9_000_000n, refund: 1_000_000n });
  for (const changed of [
    { payer: merchant }, { ledger: 43 }, { usdc_amount: 999_999n }, { max_xlm: 20_000_000n }, { xlm_spent: 10_000_001n },
  ]) assert.throws(() => verifyReceipt({ ...receipt, ...changed }, wallet, 42));
  assert.throws(() => verifyReceipt(null, wallet, 42));
});

test("demo cannot sign before setup or use non-testnet inputs", async () => {
  const config = { ...legacy, backed };
  for (const changed of [{ network: "mainnet" }, { usdc: legacy.xlm }, { backed: merchant }, { demoWalletWasm: "" }]) {
    assert.throws(() => createDemo(sdk, { ...config, ...changed }, () => {}), /testnet configuration/);
  }
  const demo = createDemo(sdk, config, () => {});
  await assert.rejects(demo.pay(), /Refresh the quote/);
  assert.equal(demo.hash, undefined);
  assert.throws(() => parseOrderIds([String(2n ** 128n)]));
});

test("legacy deployment stays read-only and cannot silently become v2", async () => {
  process.env.BACKED_V2_ID = legacy.backed;
  const handlers = await import("./handlers.mjs?legacy");
  assert.equal(handlers.deployment.backed, null);
  assert.throws(handlers.demoConfig, { reason: "setup-required" });
  await assert.rejects(handlers.issue({ merchant, invoiceId: "INV-7", usdc: "1000000" }), { reason: "setup-required" });
});

test("merchant issuance and preview use the v2 signed terms before contacting AXIS", async (t) => {
  process.env.BACKED_V2_ID = backed;
  const { demoConfig, issue, preview } = await import("./handlers.mjs?v2");
  assert.equal(demoConfig().backed, backed);
  assert.equal(demoConfig().rpcUrl, undefined);
  const request = { merchant, invoiceId: "INV-7", usdc: "1000000" };
  t.mock.method(rpc.Server.prototype, "getAccount", async (key) => new sdk.Account(key, "12"));
  let terms = null;
  t.mock.method(rpc.Server.prototype, "simulateTransaction", async (tx) => {
    const fn = tx.operations[0].func.invokeContract;
    if (fn.functionName.toString() === "authorized") return { result: { retval: nativeToScVal(true) } };
    assert.equal(Address.fromScAddress(fn.contractAddress).toString(), backed);
    if (fn.functionName.toString() === "issue_invoice") {
      assert.equal(tx.source, merchant);
      assert.deepEqual(fn.args.map(sdk.scValToNative), [merchant, "INV-7", 1_000_000n]);
      return { error: "Error(Contract, #109)" };
    }
    assert.equal(fn.functionName.toString(), "invoice_amount");
    return { result: { retval: terms === null ? xdr.ScVal.scvVoid() : val(terms) } };
  });
  assert.equal((await issue(request)).reason, "already-issued");
  assert.equal((await preview(request)).reason, "not-issued");
  terms = 1_000_001n;
  assert.equal((await preview(request)).reason, "amount-mismatch");
  assert.equal(errorReason(contractCode("Error(Contract, #108)")), "amount-mismatch");
  assert.equal(errorReason(107), "not-issued");
});
