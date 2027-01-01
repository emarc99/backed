// One tab, one disposable testnet checkout. Only public identifiers and transaction hashes
// leave the session; neither the app server nor browser storage holds a signing key.
const DUE = 1_000_000n;
const LIMIT = 10_000_000n;
const PRICE = 9n * 10n ** 18n;
const RPC = "https://soroban-testnet.stellar.org";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const random = (length) => crypto.getRandomValues(new Uint8Array(length));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function verifyReceipt(record, wallet, ledger) {
  check(record?.payer === wallet && record.ledger === ledger && record.usdc_amount === DUE &&
    record.max_xlm === LIMIT && record.xlm_spent > 0n && record.xlm_spent <= LIMIT,
    "The on-chain receipt doesn’t match this wallet, invoice, budget or ledger.");
  return { ledger, spent: record.xlm_spent, refund: LIMIT - record.xlm_spent };
}

// Compare the entire invocation tree, including all argument types and order IDs.
// Don't authorize an extra transfer, even if the RPC returns a successful simulation.
export function walletEntry(sdk, entries, wallet, payment, transfer) {
  const { inspectAuthEntry, xdr } = sdk;
  check(entries.length === 1, "Expected exactly one wallet authorization.");
  const auth = inspectAuthEntry(entries[0]);
  const node = (operation, subInvocations = []) => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      operation.body.value.hostFunction.invokeContract,
    ),
    subInvocations,
  });
  const expected = node(payment, [node(transfer)]);
  check(["address", "addressV2"].includes(auth.credentialType) && auth.address === wallet &&
    auth.invocation.toXDR("base64") === expected.toXDR("base64"), "Unexpected wallet authorization. Nothing signed.");
  return entries[0];
}

export function createDemo(sdk, config, progress) {
  const { Address, Asset, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder,
    authorizeEntry, nativeToScVal, rpc, scValToNative } = sdk;
  const networkPassphrase = Networks.TESTNET;
  const { axis, backed, xlm, usdc, usdcIssuer, demoWalletWasm } = config;
  const asset = new Asset("USDC", usdcIssuer);
  check(config.network === "testnet" && StrKey.isValidContract(backed) && StrKey.isValidContract(axis) &&
    /^[a-f0-9]{64}$/.test(demoWalletWasm) && asset.contractId(networkPassphrase) === usdc &&
    Asset.native().contractId(networkPassphrase) === xlm, "Invalid Stellar testnet configuration.");
  const server = new rpc.Server(RPC, { timeout: 15000 });
  const fee = Keypair.random();
  const owner = Keypair.random();
  const merchantKey = Keypair.random();
  const makerKey = Keypair.random();
  const merchant = merchantKey.publicKey();
  const maker = makerKey.publicKey();
  const invoice = `WEB-${hex(random(8)).toUpperCase()}`;
  const address = (key) => new Address(key).toScVal();
  const val = (n, type = "i128") => nativeToScVal(n, { type });
  const identity = [address(merchant), val(invoice, "string")];
  const call = (id, method, ...args) => new Contract(id).call(method, ...args);
  let wallet, orderId, issuedHash, hash, confirmed, quote, expires;
  let started = false;
  let busy = false;
  let failed = false;

  async function transaction(source, ...operations) {
    const builder = new TransactionBuilder(await server.getAccount(source.publicKey()), { fee: "10000", networkPassphrase });
    for (const op of operations) builder.addOperation(op);
    return builder.setTimeout(90).build();
  }

  async function simulate(tx) {
    for (let i = 0; ; i++) {
      try {
        const result = await server.simulateTransaction(tx);
        if (i >= 2 || !/queue full|too busy/i.test(result.error ?? "")) return result;
      } catch (error) {
        if (i >= 2 || !/queue full|too busy|429|503|504/i.test(error.message)) throw error;
      }
      await sleep(800 * (i + 1));
    }
  }

  function success(sim) {
    if (rpc.Api.isSimulationError(sim)) {
      const code = /Error\(Contract, #(\d+)\)/.exec(sim.error)?.[1];
      if (code === "709") throw new Error("AXIS can’t fill this order within 1 XLM. Refresh the quote.");
      if (code === "104") throw new Error("This invoice has already been paid. Check the receipt.");
      throw new Error(code ? `Contract refused the simulation (#${code}).` : "Testnet simulation unavailable. Try again shortly.");
    }
    return sim.result;
  }

  // Poll by the local hash. A timeout or transport error is NOT a failed transaction;
  // a payment with an unknown outcome can only be checked, never sent again.
  async function waitFor(txHash) {
    const until = Date.now() + 65000;
    do {
      const tx = await server.getTransaction(txHash);
      if (tx.status === "SUCCESS") return tx;
      if (tx.status === "FAILED") {
        if (txHash === hash) failed = true;
        throw new Error(`Transaction failed on testnet: ${txHash}`);
      }
      await sleep(1400);
    } while (Date.now() < until);
    throw new Error(`Confirmation pending: ${txHash}`);
  }

  async function send(tx, signers, payment = false) {
    tx.sign(...signers);
    const txHash = hex(tx.hash());
    if (payment) hash = txHash;
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      if (payment) hash = undefined;
      throw new Error(`Testnet did not accept the transaction (${sent.status}).`);
    }
    check(sent.hash === txHash, "The network reported an unexpected transaction hash.");
    return waitFor(txHash);
  }

  async function invoke(key, op) {
    const tx = await transaction(key, op);
    const sim = await simulate(tx);
    success(sim);
    return send(rpc.assembleTransaction(tx, sim).build(), [key]);
  }

  async function view(id, method, ...args) {
    const tx = await transaction(fee, call(id, method, ...args));
    return scValToNative(success(await simulate(tx)).retval);
  }

  async function setup() {
    check(!started, "Start a fresh session.");
    started = true;
    progress("Funding disposable testnet accounts with Friendbot…");
    const response = await fetch(`https://friendbot.stellar.org/?addr=${fee.publicKey()}`, {
      signal: AbortSignal.timeout(30000),
    });
    check(response.ok, `Friendbot is unavailable (${response.status}). Try later.`);

    progress("Opening test USDC trustlines and buying the maker’s 0.1 USDC…");
    const accounts = [merchant, maker].flatMap((destination) => [
      Operation.createAccount({ destination, startingBalance: "5" }),
      Operation.changeTrust({ asset, source: destination }),
    ]);
    // Only the staged maker gets classic DEX inventory. The client's later payment
    // is a Soroban invocation, never a classic path payment.
    const buy = Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: "1", destination: maker, destAsset: asset, destAmount: "0.1", path: [],
    });
    await send(await transaction(fee, ...accounts, buy), [fee, merchantKey, makerKey]);

    progress("Creating the contract wallet and issuing the invoice…");
    const [created, issued] = await Promise.all([
      invoke(fee, Operation.createCustomContract({
        address: new Address(fee.publicKey()),
        wasmHash: Uint8Array.from(demoWalletWasm.match(/../g), (byte) => parseInt(byte, 16)),
        salt: random(32),
        constructorArgs: [val(owner.rawPublicKey(), "bytes")],
      })),
      invoke(merchantKey, call(backed, "issue_invoice", ...identity, val(DUE))),
    ]);
    wallet = scValToNative(created.returnValue);
    check(StrKey.isValidContract(wallet), "Wallet deployment did not return a contract address.");
    issuedHash = issued.txHash;

    progress("Funding the wallet with 1 XLM and posting one expiring AXIS order…");
    const { sequence } = await server.getLatestLedger();
    expires = Math.floor(Date.now() / 1000) + 900;
    const approval = nativeToScVal({ amount: DUE, asset: usdc, live_until: sequence + 400 }, {
      type: { amount: ["symbol", "i128"], asset: ["symbol", "address"], live_until: ["symbol", "u32"] },
    });
    const [listed] = await Promise.all([
      invoke(makerKey, call(axis, "trade",
        val(1, "u32"), val(1, "u32"), address(maker), val(DUE), address(usdc), address(xlm),
        val(PRICE), val([], "u128"), val(1n, "u64"), val(expires, "u64"), approval)),
      invoke(fee, call(xlm, "transfer", address(fee.publicKey()), address(wallet), val(LIMIT))),
    ]);
    [, , orderId] = scValToNative(listed.returnValue);
    check(orderId, "AXIS did not post the staged order.");
    return { wallet, merchant, invoice, issuedHash, orderId, expires };
  }

  function paymentArgs(amount = DUE, limit = LIMIT) {
    return [address(wallet), ...identity, val(amount), val(limit), val([orderId], "u128")];
  }

  async function record(args) {
    const op = call(backed, "pay_invoice", ...args);
    const sim = await simulate(await transaction(fee, op));
    return { op, sim };
  }

  async function refresh() {
    quote = null;
    check(!hash && orderId && Date.now() / 1000 < expires, "This order is no longer available. Start a fresh demo.");
    const [amount, { sim }] = await Promise.all([view(backed, "invoice_amount", ...identity), record(paymentArgs())]);
    check(amount === DUE, "The merchant’s on-chain amount doesn’t match.");
    const receipt = scValToNative(success(sim).retval);
    check(receipt.payer === wallet && receipt.usdc_amount === DUE && receipt.max_xlm === LIMIT &&
      receipt.xlm_spent > 0n && receipt.xlm_spent <= LIMIT, "Unexpected quote from Backed.");
    quote = { spent: receipt.xlm_spent, until: Math.min(Date.now() + 120000, expires * 1000) };
    return { ...quote };
  }

  async function refuse(kind) {
    const cases = { short: [900_000n, LIMIT, 108], budget: [DUE, 1_000_000n, 709], duplicate: [DUE, LIMIT, 104] };
    const [amount, limit, expected] = cases[kind];
    const { sim } = await record(paymentArgs(amount, limit));
    const actual = Number(/Error\(Contract, #(\d+)\)/.exec(sim.error ?? "")?.[1]);
    check(rpc.Api.isSimulationError(sim) && actual === expected,
      `Simulation did not produce the expected refusal${actual ? ` (got #${actual})` : ""}. Nothing submitted.`);
    const [terms, receipt] = await Promise.all([
      view(backed, "invoice_amount", ...identity), view(backed, "invoice", ...identity),
    ]);
    check(terms === DUE, "Could not verify the issued amount.");
    if (kind === "duplicate") {
      const saved = verifyReceipt(receipt, wallet, confirmed.ledger);
      check(saved.spent === confirmed.spent, "The saved spend changed.");
    }
    else check(!receipt, "This invoice is no longer open.");
    return actual;
  }

  async function verify(tx) {
    check(tx.status === "SUCCESS" && tx.txHash === hash, "Payment is not confirmed.");
    const [receipt, received, left] = await Promise.all([
      view(backed, "invoice", ...identity), view(usdc, "balance", address(merchant)), view(xlm, "balance", address(wallet)),
    ]);
    const result = verifyReceipt(receipt, wallet, tx.ledger);
    check(result.spent === scValToNative(tx.returnValue).xlm_spent && received === DUE && left === result.refund,
      "Receipt and balances did not reconcile. Check the transaction before continuing.");
    confirmed = result;
    return { ...result, hash };
  }

  async function pay() {
    check(!busy && !hash, "Check the previous payment before proceeding.");
    check(quote && Date.now() < quote.until, "Refresh the quote before approving.");
    busy = true;
    try {
      const args = paymentArgs();
      const { op, sim } = await record(args);
      const recorded = success(sim);
      check(scValToNative(recorded.retval).xlm_spent === quote.spent, "The quote changed. Refresh before approving.");
      const transfer = call(xlm, "transfer", address(wallet), address(backed), val(LIMIT));
      const entry = walletEntry(sdk, recorded.auth, wallet, op, transfer);
      const signed = await authorizeEntry(entry, owner, sim.latestLedger + 30, networkPassphrase, wallet);
      const tx = await transaction(fee, Operation.invokeContractFunction({
        contract: backed, function: "pay_invoice", args, auth: [signed],
      }));
      const enforced = await simulate(tx);
      check(scValToNative(success(enforced).retval).xlm_spent === quote.spent, "Quote changed. Refresh before approving.");
      progress("Wallet authorized. Waiting for ledger confirmation…");
      const paid = await send(rpc.assembleTransaction(tx, enforced).build(), [fee], true);
      progress("Reconciling the contract receipt and both balances…");
      return await verify(paid);
    } finally {
      busy = false;
    }
  }

  return {
    setup, refresh, refuse, pay,
    recheck: async () => verify(await waitFor(hash)),
    get hash() { return hash; },
    get failed() { return failed; },
  };
}
